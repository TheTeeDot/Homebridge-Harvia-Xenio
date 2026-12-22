import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { API, Characteristic, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import { HarviaClient } from '../src/api/client.js';
import { HarviaXenioPlatform } from '../src/platform.js';
import { FEATURE_DEFAULTS } from '../src/settings.js';
import { FakeHarvia, until } from './fake-harvia.js';

// Homebridge does not export its API class, and the point is to test against the real one.
const homebridgeDir = dirname(createRequire(import.meta.url).resolve('homebridge'));
const { HomebridgeAPI } = await import(pathToFileURL(join(homebridgeDir, 'api.js')).href);

let harvia: FakeHarvia;
let api: API & { signalFinished(): void; signalShutdown(): void };
let accessories: Map<string, PlatformAccessory>;
let logs: string[];

beforeEach(async () => {
  harvia = new FakeHarvia();
  await harvia.start();
  begin();
});
afterEach(async () => {
  api.signalShutdown();
  await harvia.stop();
});

function begin(): void {
  api = new HomebridgeAPI();
  accessories = new Map();
  logs = [];
  api.on('registerPlatformAccessories' as never, ((list: PlatformAccessory[]) =>
    list.forEach((accessory) => accessories.set(accessory.context.kind, accessory))) as never);
  api.on('unregisterPlatformAccessories' as never, ((list: PlatformAccessory[]) =>
    list.forEach((accessory) => accessories.delete(accessory.context.kind))) as never);
}

function launch(config: Record<string, unknown> = {}, cached: PlatformAccessory[] = []): void {
  const add = (message: string): void => void logs.push(message);
  const log = { info: add, warn: add, error: add, debug: add } as unknown as Logging;
  const client = new HarviaClient('', '', {
    discoveryUrl: harvia.url, allowAnyEndpoint: true,
    tokens: { getIdToken: async () => 'secret-token', invalidate: () => undefined },
  });
  const platform = new HarviaXenioPlatform(log, {
    platform: 'HarviaXenio', username: 'user@example.com', password: 'secret-password', ...config,
  } as PlatformConfig, api, client);
  cached.forEach((accessory) => {
    platform.configureAccessory(accessory);
    accessories.set(accessory.context.kind, accessory);
  });
  api.signalFinished();
}

function characteristic(kind: string, service: string, name: string): Characteristic {
  const { Service, Characteristic: C } = api.hap as any;
  return accessories.get(kind)!.getService(Service[service])!.getCharacteristic(C[name]);
}

const get = (kind: string, service: string, name: string) => characteristic(kind, service, name).handleGetRequest();
const set = (kind: string, service: string, name: string, value: string | number | boolean) =>
  characteristic(kind, service, name).handleSetRequest(value);
const everything = Object.fromEntries(Object.keys(FEATURE_DEFAULTS).map((key) => [key, true]));

test('creates the default accessories, and nothing that could surprise', async () => {
  launch();
  await until(() => harvia.sockets.length === 4, 'the live feeds');
  assert.deepEqual([...accessories.keys()].sort(),
    ['doorSensor', 'light', 'readySensor', 'sessionTimer', 'temperatureSensor', 'thermostat']);
  assert.deepEqual(harvia.commands, [], 'starting the plugin sends no command');
  assert.equal(await get('thermostat', 'Thermostat', 'TargetHeatingCoolingState'), 0);
  assert.equal(await get('thermostat', 'Thermostat', 'TargetTemperature'), 80);
  assert.equal(await get('temperatureSensor', 'TemperatureSensor', 'CurrentTemperature'), 21);
});

test('every accessory reads and writes the right cloud field', async () => {
  launch(everything);
  await until(() => harvia.sockets.length === 4, 'the live feeds');
  assert.equal(accessories.size, 14);
  const writes: [string, string, string, string | number | boolean, Record<string, unknown>][] = [
    ['thermostat', 'Thermostat', 'TargetTemperature', 95, { targetTemp: 95 }],
    ['thermostat', 'Thermostat', 'TargetTemperature', 110, { targetTemp: 110 }],
    ['thermostat', 'Thermostat', 'TargetHeatingCoolingState', 1, { active: 1 }],
    ['light', 'Lightbulb', 'On', true, { light: 1 }],
    ['fan', 'Fanv2', 'Active', 1, { fan: 1 }],
    ['steamer', 'HumidifierDehumidifier', 'Active', 1, { steamEn: 1 }],
    ['steamer', 'HumidifierDehumidifier', 'RelativeHumidityHumidifierThreshold', 25, { targetRh: 25 }],
    ['aroma', 'Switch', 'On', true, { aromaEn: 1 }],
    ['dehumidifier', 'Switch', 'On', true, { dehumEn: 1 }],
    ['autoLight', 'Switch', 'On', true, { autoLight: 1 }],
    ['autoFan', 'Switch', 'On', true, { autoFan: 1 }],
    ['sessionTimer', 'Valve', 'SetDuration', 7200, { onTime: 120 }],
    ['powerSwitch', 'Switch', 'On', false, { active: 0 }],
  ];
  for (const [kind, service, name, value, command] of writes) {
    await set(kind, service, name, value);
    assert.deepEqual(harvia.commands.at(-1), command, `${kind} ${name}`);
    assert.equal(await get(kind, service, name), value, `${kind} ${name}`);
  }
  assert.equal(harvia.commands.length, writes.length);
});

test('live updates reach HomeKit', async () => {
  launch(everything);
  await until(() => harvia.sockets.length === 4, 'the live feeds');
  harvia.pushState({ active: 1, statusCodes: 14 });
  harvia.pushTelemetry({ temperature: 82, heatOn: true, remainingTime: 90, humidity: 12 });
  const value = (kind: string, service: string, name: string) => characteristic(kind, service, name).value;
  await until(() => value('readySensor', 'OccupancySensor', 'OccupancyDetected') === 1, 'ready');
  assert.equal(value('thermostat', 'Thermostat', 'CurrentHeatingCoolingState'), 1);
  assert.equal(value('thermostat', 'Thermostat', 'CurrentTemperature'), 82);
  assert.equal(value('doorSensor', 'ContactSensor', 'ContactSensorState'), 1);
  assert.equal(value('humiditySensor', 'HumiditySensor', 'CurrentRelativeHumidity'), 12);
  assert.equal(value('powerSwitch', 'Switch', 'On'), true);
  const remaining = Number(await get('sessionTimer', 'Valve', 'RemainingDuration'));
  assert.ok(remaining > 5390 && remaining <= 5400, String(remaining));
});

test('a refused start is an error in HomeKit, with the reason in the log', async () => {
  harvia.state.statusCodes = 14;
  launch(everything);
  await until(() => harvia.sockets.length === 4, 'the live feeds');
  await assert.rejects(set('thermostat', 'Thermostat', 'TargetHeatingCoolingState', 1));
  await assert.rejects(set('powerSwitch', 'Switch', 'On', true));
  assert.ok(logs.some((line) => /door is open/.test(line)));
  await until(() => characteristic('powerSwitch', 'Switch', 'On').value === false, 'the switch to go back');
  assert.deepEqual(harvia.commands, []);
});

test('the session timer can stop the sauna but not start it', async () => {
  launch();
  await until(() => harvia.sockets.length === 4, 'the live feeds');
  await assert.rejects(set('sessionTimer', 'Valve', 'Active', 1));
  assert.deepEqual(harvia.commands, []);
  harvia.pushState({ active: 1 });
  await until(() => characteristic('sessionTimer', 'Valve', 'Active').value === 1, 'on');
  await set('sessionTimer', 'Valve', 'Active', 0);
  assert.deepEqual(harvia.commands, [{ active: 0 }]);
});

test('after a restart without Harvia, cached accessories give no response, then recover', async (t) => {
  launch({ fan: true });
  await until(() => harvia.sockets.length === 4, 'the live feeds');
  const cached = [...accessories.values()];
  api.signalShutdown();

  t.mock.timers.enable({ apis: ['setTimeout'] });
  begin();
  harvia.intercept = () => ({ status: 503, body: {} });
  harvia.sockets = [];
  launch({ fan: false }, cached);
  await untilTicks(() => logs.some((line) => /connection problem/.test(line)));
  await assert.rejects(get('thermostat', 'Thermostat', 'TargetHeatingCoolingState'));
  await assert.rejects(get('doorSensor', 'ContactSensor', 'ContactSensorState'));
  assert.equal(accessories.has('fan'), false, 'a feature that was switched off is removed');

  harvia.intercept = undefined;
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  await until(() => logs.some((line) => /Connected to Harvia again/.test(line)), 'the recovery');
  assert.equal(await get('thermostat', 'Thermostat', 'TargetHeatingCoolingState'), 0);
  assert.ok(!logs.some((line) => /secret-|user@example/.test(line)), 'no login details in the log');
});

async function untilTicks(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100_000 && !check(); i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(check());
}
