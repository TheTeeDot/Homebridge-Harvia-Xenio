import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Sauna, TIMINGS, wholeDegrees, type SaunaOptions } from '../src/sauna.js';
import { decodeStatus, toBool, type JsonObject } from '../src/status.js';
import { parseSettings } from '../src/settings.js';
import { homeKitName } from '../src/platform.js';
import { sleep, until } from './fake-harvia.js';

const FAST = {
  ...TIMINGS, commandDeadline: 80, settle: 20, startConfirm: 60, startRecheck: 20,
  offChecks: [30, 30, 30], heatMismatch: 40, heatPause: 20, dryingMax: 250,
};
const IDLE = { active: 0, statusCodes: 12, targetTemp: 80, targetRh: 0, onTime: 360, light: 0 };

class FakeCloud {
  reported: JsonObject = { ...IDLE };
  sent: JsonObject[] = [];
  obeys = true;
  reads = 0;
  onRead: (() => Promise<void> | void) | undefined;
  onSend: ((payload: JsonObject) => Promise<void> | void) | undefined;

  async getDeviceState(): Promise<JsonObject> {
    this.reads += 1;
    await this.onRead?.();
    return { ...this.reported };
  }

  async requestStateChange(_id: string, payload: JsonObject): Promise<void> {
    this.sent.push(payload);
    await this.onSend?.(payload);
    if (this.obeys) Object.assign(this.reported, payload);
  }
}

const open: Sauna[] = [];
afterEach(() => open.splice(0).forEach((sauna) => sauna.dispose()));

async function setup(reported: JsonObject = {}, options: Partial<SaunaOptions> = {}, timings: Partial<typeof TIMINGS> = {}) {
  const cloud = new FakeCloud();
  Object.assign(cloud.reported, reported);
  const logs: string[] = [];
  const add = (message: string): void => void logs.push(message);
  const sauna = new Sauna('xenio-1', cloud, {
    requireDoorClosed: true, requireRemoteStart: true, readyTemperature: undefined, staleAfterMs: 60_000, ...options,
  }, { info: add, warn: add, error: add, debug: add }, { ...FAST, ...timings });
  open.push(sauna);
  await sauna.refresh();
  return { cloud, sauna, logs };
}

const frame = (data: JsonObject, timestamp = Date.now()) => ({ data, timestamp });

test('status bits match the readings posted by ha-harvia-sauna users', () => {
  for (const [code, doorOpen, remoteAllowed] of [
    [4108, false, true], [137484, false, true], [399374, true, true], [393230, true, true],
    [0x80004, false, false], [0x0c, false, true], [528644, false, false],
  ] as const) {
    assert.deepEqual([decodeStatus(code)?.doorOpen, decodeStatus(String(code))?.remoteAllowed], [doorOpen, remoteAllowed], String(code));
  }
  assert.equal(decodeStatus(203052)?.targetReached, true);
  assert.equal(decodeStatus(undefined), undefined);
  assert.equal(decodeStatus('junk'), undefined);
  assert.equal(toBool(null), undefined);
});

test('nothing is shown before the first state, and an unreadable one is not "off"', async () => {
  const { sauna } = await setup({ active: 1 });
  sauna.applyState({ active: null });
  sauna.applyState({ active: 'garbage' });
  assert.equal(sauna.isOn, true);

  const fresh = new Sauna('x', new FakeCloud(), {
    requireDoorClosed: true, requireRemoteStart: true, readyTemperature: undefined, staleAfterMs: 1000,
  }, console, FAST);
  assert.equal(fresh.reachable, false);
});

test('old state stops being shown', async () => {
  const { sauna } = await setup({}, { staleAfterMs: 20 });
  assert.equal(sauna.reachable, true);
  await sleep(30);
  assert.equal(sauna.reachable, false);
});

test('a start is sent once, after a fresh look at the state', async () => {
  const { cloud, sauna } = await setup();
  const readsBefore = cloud.reads;
  await Promise.all([sauna.turnOn(), sauna.turnOn()]);
  assert.deepEqual(cloud.sent, [{ active: 1 }]);
  assert.equal(cloud.reads, readsBefore + 1);
  assert.equal(sauna.isOn, true);
  await sleep(150);
  assert.deepEqual(cloud.sent, [{ active: 1 }]);
  assert.equal(sauna.isOn, true);
});

test('a start is refused with the door open, remote use off, or no status', async () => {
  for (const [statusCodes, reason] of [[14, /door is open/], [4, /remote use/], [undefined, /does not report/]] as const) {
    const { cloud, sauna } = await setup({ statusCodes });
    await assert.rejects(sauna.turnOn(), reason);
    await assert.rejects(sauna.setToggle('steamEn', true), reason);
    await assert.rejects(sauna.setToggle('dehumEn', true), reason);
    assert.deepEqual(cloud.sent, []);
    assert.equal(sauna.isOn, false);
  }
});

test('the start check uses the current door state, not the last known one', async () => {
  const { cloud, sauna } = await setup();
  cloud.reported.statusCodes = 14;
  await assert.rejects(sauna.turnOn(), /door is open/);
  cloud.reported.statusCodes = 12;
  await sauna.turnOn();
  assert.deepEqual(cloud.sent, [{ active: 1 }]);
});

test('a remote start is offered only when the sauna is off and would accept one', async () => {
  for (const [statusCodes, options, expected] of [
    [12, {}, true], [4, {}, false], [14, {}, false], [14, { requireDoorClosed: false }, true],
    [4, { requireRemoteStart: false }, false], [undefined, {}, undefined], ['junk', {}, undefined],
  ] as const) {
    const { sauna } = await setup({ statusCodes }, options);
    assert.equal(sauna.canStartRemotely, expected, `${statusCodes} ${JSON.stringify(options)}`);
  }
  assert.equal((await setup({ active: 1 })).sauna.canStartRemotely, false, 'already on');
});

test('a remote start is not offered from a start until "off" is confirmed', async () => {
  const { cloud, sauna } = await setup();
  await sauna.turnOn();
  assert.equal(sauna.canStartRemotely, false, 'start sent');
  sauna.applyState({ active: 1 });
  cloud.obeys = false;
  await sauna.turnOff();
  assert.equal(sauna.isOn, false);
  assert.equal(sauna.canStartRemotely, false, 'off sent, not confirmed');
  sauna.applyState({ active: 0 });
  assert.equal(sauna.canStartRemotely, undefined, 'the status from before the session does not count');
  sauna.applyState({ active: 0, statusCodes: 4 });
  assert.equal(sauna.canStartRemotely, false);
  sauna.applyState({ statusCodes: 12 });
  assert.equal(sauna.canStartRemotely, true);
});

test('an old status is not renewed by news about something else', async () => {
  const { sauna } = await setup({}, { staleAfterMs: 40 });
  assert.equal(sauna.canStartRemotely, true);
  await sleep(50);
  sauna.applyState({ active: 0, light: 1 });
  assert.equal(sauna.reachable, true);
  assert.equal(sauna.canStartRemotely, undefined);
});

test('each start check can be switched off by itself', async () => {
  const { cloud, sauna } = await setup({ statusCodes: 4 }, { requireRemoteStart: false });
  await sauna.turnOn();
  assert.deepEqual(cloud.sent, [{ active: 1 }]);
  const other = await setup({ statusCodes: 6 }, { requireRemoteStart: false });
  await assert.rejects(other.sauna.turnOn(), /door is open/);
});

test('no start when the state cannot be read, also when the answer comes too late', async () => {
  const { cloud, sauna } = await setup();
  cloud.onRead = () => {
    throw new Error('offline');
  };
  await assert.rejects(sauna.turnOn(), /could not be checked/);
  cloud.onRead = () => sleep(150);
  await assert.rejects(sauna.turnOn(), /could not be checked/);
  await sleep(200);
  assert.deepEqual(cloud.sent, []);
});

test('a start that fails is followed by "off"', async () => {
  const { cloud, sauna } = await setup();
  // The command arrives but the answer gets lost.
  cloud.onSend = (payload) => (payload.active === 1 ? sleep(120) : undefined);
  await assert.rejects(sauna.turnOn(), /in time/);
  assert.equal(sauna.isOn, false);
  await sleep(300);
  assert.equal(cloud.sent.at(-1)?.active, 0);
  assert.equal(cloud.reported.active, 0);
});

test('a start the panel never confirms is cancelled', async () => {
  const { cloud, sauna, logs } = await setup();
  cloud.obeys = false;
  await sauna.turnOn();
  assert.equal(sauna.isOn, true);
  await until(() => cloud.sent.length >= 2, 'the cancel');
  assert.deepEqual(cloud.sent.slice(0, 2), [{ active: 1 }, { active: 0 }]);
  assert.equal(sauna.isOn, false);
  assert.ok(logs.some((line) => /did not confirm the start/.test(line)));
});

test('a confirmed start is left alone', async () => {
  const { cloud, sauna } = await setup();
  cloud.obeys = false;
  await sauna.turnOn();
  sauna.applyState({ active: 0 }); // the old value repeated
  assert.equal(sauna.isOn, true);
  sauna.applyState({ active: 1 });
  sauna.applyState({ active: 0 }); // switched off at the panel
  assert.equal(sauna.isOn, false);
  await sleep(150);
  assert.deepEqual(cloud.sent, [{ active: 1 }]);
});

test('off during a start wins', async () => {
  const { cloud, sauna } = await setup();
  cloud.onRead = () => sleep(30);
  const start = sauna.turnOn();
  const refused = assert.rejects(start);
  await sleep(5);
  await sauna.turnOff();
  await refused;
  await sleep(120);
  assert.ok(cloud.sent.every((command) => command.active === 0), JSON.stringify(cloud.sent));
  assert.equal(sauna.isOn, false);
});

test('a rejected "off" fails, still shows on, and is sent again', async () => {
  const { cloud, sauna } = await setup({ active: 1 });
  let failures = 2;
  cloud.onSend = () => {
    if (failures-- > 0) throw new Error('rejected');
  };
  await assert.rejects(sauna.turnOff(), /rejected/);
  assert.equal(sauna.isOn, true);
  await until(() => cloud.reported.active === 0, 'the repeated off');
  await until(() => !sauna.isOn, 'off to show');
});

test('an "off" that Harvia accepts but the sauna ignores shows as on again', async () => {
  const { cloud, sauna, logs } = await setup({ active: 1 });
  cloud.obeys = false;
  await sauna.turnOff();
  await until(() => sauna.isOn, 'on to show again');
  await until(() => logs.some((line) => /MAY STILL BE ON/.test(line)), 'the final error');
  assert.ok(cloud.sent.length >= 3);
});

test('starting at the panel soon after "off" is respected', async () => {
  const { cloud, sauna } = await setup({ active: 1 });
  await sauna.turnOff();
  sauna.applyState({ active: 0 });
  sauna.applyState({ active: 1 });
  cloud.reported.active = 1;
  await sleep(150);
  assert.deepEqual(cloud.sent, [{ active: 0 }]);
  assert.equal(sauna.isOn, true);
});

test('old telemetry cannot switch the sauna on or off', async () => {
  const { sauna } = await setup();
  sauna.applyTelemetry(frame({ heatOn: true, temperature: 80 }));
  assert.equal(sauna.isOn, false);
  sauna.applyState({ active: 1 });
  sauna.applyTelemetry(frame({ heatOn: false }, Date.now() + 1));
  assert.equal(sauna.isOn, true);
});

test('lasting heat with the state at off is re-read, then shown as on', async () => {
  const { cloud, sauna } = await setup();
  let at = Date.now();
  sauna.applyTelemetry(frame({ heatOn: true }, at));
  await sleep(50);
  const reads = cloud.reads;
  sauna.applyTelemetry(frame({ heatOn: true }, ++at));
  assert.equal(sauna.isOn, false);
  await until(() => cloud.reads === reads + 1, 'the re-read');
  await sleep(5);
  sauna.applyTelemetry(frame({ heatOn: true }, at)); // the same frame proves nothing
  assert.equal(sauna.isOn, false);
  sauna.applyTelemetry(frame({ heatOn: true }, ++at));
  assert.equal(sauna.isOn, true);
  sauna.applyTelemetry(frame({ heatOn: false }, ++at));
  assert.equal(sauna.isOn, true, 'it may only be pausing at the target');
  sauna.applyTelemetry(frame({ heatOn: true }, ++at));
  await sleep(30);
  assert.equal(sauna.isOn, true, 'heat again, so it was a pause');
  sauna.applyTelemetry(frame({ heatOn: false }, ++at));
  await sleep(30);
  assert.equal(sauna.isOn, false);
});

test('when the measurements stop, a heater that was running is not shown as off', async () => {
  const { sauna } = await setup({}, {}, { telemetryStale: 40 });
  let at = Date.now();
  sauna.applyTelemetry(frame({ heatOn: true }, at));
  await sleep(50);
  sauna.applyTelemetry(frame({ heatOn: true }, ++at));
  await sleep(5);
  sauna.applyTelemetry(frame({ heatOn: true }, ++at));
  await sleep(60);
  await sauna.refresh();
  assert.equal(sauna.isOn, true);
  assert.equal(sauna.canStartRemotely, false);
});

test('a pause of the heater does not confirm an "off" when the state is wrong', async () => {
  const { cloud, sauna } = await setup({}, {}, { heatPause: 70, offChecks: [30, 30, 30, 30, 30, 30] });
  let at = Date.now();
  sauna.applyTelemetry(frame({ heatOn: true }, at));
  await sleep(50);
  sauna.applyTelemetry(frame({ heatOn: true }, ++at));
  await sleep(5);
  sauna.applyTelemetry(frame({ heatOn: true }, ++at));
  await sauna.turnOff();
  sauna.applyTelemetry(frame({ heatOn: false }, ++at));
  await sleep(40);
  sauna.applyTelemetry(frame({ heatOn: true }, ++at));
  await sleep(30);
  assert.ok(cloud.sent.length >= 3, '"off" is sent again');
  assert.equal(sauna.isOn, true);
});

test('a push that arrives during a read is not overwritten by it', async () => {
  const { cloud, sauna } = await setup({ active: 0 });
  cloud.onRead = () => sleep(20);
  const read = sauna.refresh();
  sauna.applyState({ active: 1 });
  await read;
  assert.equal(sauna.isOn, true);
});

test('ready: at the target, held through a dip, reset by off', async () => {
  const { sauna } = await setup({ active: 1 });
  sauna.applyTelemetry(frame({ temperature: 79 }));
  assert.equal(sauna.ready, false);
  sauna.applyTelemetry(frame({ temperature: 80 }, Date.now() + 1));
  assert.equal(sauna.ready, true);
  sauna.applyTelemetry(frame({ temperature: 70 }, Date.now() + 2));
  assert.equal(sauna.ready, true);
  sauna.applyState({ active: 0 });
  assert.equal(sauna.ready, false);
});

test('ready: ignores the last reading of an old session and honours a fixed temperature', async () => {
  const { sauna } = await setup({ active: 1 }, { readyTemperature: 65 });
  sauna.applyTelemetry(frame({ temperature: 85 }, Date.now() - 24 * 3600_000));
  assert.equal(sauna.ready, false);
  sauna.applyState({ statusCodes: 12 | 32 }); // target reached is not the fixed temperature
  assert.equal(sauna.ready, false);
  sauna.applyTelemetry(frame({ temperature: 66 }));
  assert.equal(sauna.ready, true);
});

test('temperature, humidity and session limits', async () => {
  const { cloud, sauna } = await setup({ targetTemp: 80, targetRh: 50 });
  await sauna.setTargetTemperature(110);
  await sauna.setTargetHumidity(90);
  await sauna.setSessionMinutes(5);
  await sauna.setSessionMinutes(170);
  await sauna.setTargetTemperature(500);
  assert.deepEqual(cloud.sent, [
    { targetTemp: 110, targetRh: 30 }, { targetRh: 30 }, { onTime: 60 }, { onTime: 180 }, { targetTemp: 110 },
  ]);
  assert.equal(wholeDegrees(42.6, 43), 42);
  assert.equal(wholeDegrees(43.33, 43), 44);
  assert.equal(wholeDegrees(80, 80), 80);
});

test('a setting ignored by the sauna goes back to the real value', async () => {
  const { cloud, sauna } = await setup();
  cloud.obeys = false;
  await sauna.setToggle('light', true);
  sauna.applyState({ light: 0 });
  assert.equal(sauna.toggle('light'), true);
  await sleep(100);
  assert.equal(sauna.toggle('light'), false);
});

test('hand-edited settings', () => {
  const pollOf = (pollSeconds: unknown): number => parseSettings({ pollSeconds }).pollSeconds;
  assert.deepEqual([0, 'abc', NaN, -5, '90', 1e9, undefined].map(pollOf), [30, 60, 60, 30, 90, 600, 60]);
  assert.equal(parseSettings({ requireDoorClosed: 'false' }).requireDoorClosed, true);
  assert.equal(parseSettings({}).features.powerSwitch, false);
  assert.equal(parseSettings({}).features.steamer, false);
  assert.equal(parseSettings({}).readyTemperature, undefined);
  assert.equal(homeKitName("Troy's (big) Sauna!"), "Troy's big Sauna");
  assert.equal(homeKitName('***'), 'Sauna');
});

/** Let telemetry report heat for long enough after the state went to off. */
async function keepHeating(sauna: Sauna, temperature: number): Promise<void> {
  let at = Date.now();
  sauna.applyTelemetry(frame({ heatOn: true, temperature }, at));
  await sleep(50);
  sauna.applyTelemetry(frame({ heatOn: true }, ++at));
  await sleep(10);
  sauna.applyTelemetry(frame({ heatOn: true }, ++at));
}

test('drying after a session is not a session, not a failed off, and not cold', async () => {
  const { cloud, sauna, logs } = await setup({ active: 1, dehumEn: 1 });
  await sauna.turnOff();
  sauna.applyState({ active: 0 });
  await keepHeating(sauna, 70);
  assert.deepEqual([sauna.isOn, sauna.isDrying, sauna.ready], [false, true, false]);
  assert.ok(logs.some((line) => /is drying/.test(line)));
  assert.ok(!logs.some((line) => /not confirmed|MAY STILL/.test(line)));
  await sauna.turnOff(); // cannot stop it, so nothing is sent
  assert.deepEqual(cloud.sent, [{ active: 0 }]);
  sauna.applyTelemetry(frame({ heatOn: false }, Date.now() + 10));
  assert.equal(sauna.isDrying, false);
});

test('heat that does not look like drying is still shown as on', async () => {
  const warming = await setup({ dehumEn: 1 });
  await keepHeating(warming.sauna, 45);
  assert.equal(warming.sauna.isDrying, true);
  warming.sauna.applyTelemetry(frame({ heatOn: true, temperature: 58 }, Date.now() + 10));
  assert.deepEqual([warming.sauna.isOn, warming.sauna.isDrying], [true, false]);

  const noDrying = await setup({ dehumEn: 0 });
  await keepHeating(noDrying.sauna, 45);
  assert.deepEqual([noDrying.sauna.isOn, noDrying.sauna.isDrying], [true, false]);
});

test('a failed "off" is still caught with the dehumidifier setting on', async () => {
  const { cloud, sauna, logs } = await setup({ active: 1, dehumEn: 1 });
  cloud.obeys = false;
  await sauna.turnOff();
  await until(() => logs.some((line) => /MAY STILL BE ON.*drying/.test(line)), 'the error');
  assert.deepEqual([sauna.isOn, sauna.isDrying], [true, false]);
  assert.ok(cloud.sent.length >= 3);
});

test('"off" for a sauna that is off is skipped only when it could start drying', async () => {
  const drying = await setup({ dehumEn: 1 });
  await drying.sauna.turnOff();
  assert.deepEqual(drying.cloud.sent, []);
  drying.cloud.reported.active = 1; // a lost push: the fresh read finds it on
  await drying.sauna.turnOff();
  assert.deepEqual(drying.cloud.sent, [{ active: 0 }]);

  const unreadable = await setup({ dehumEn: 1 });
  unreadable.cloud.onRead = () => sleep(150);
  await unreadable.sauna.turnOff();
  assert.deepEqual(unreadable.cloud.sent, [{ active: 0 }]);

  const pending = await setup({ dehumEn: 1 });
  pending.cloud.obeys = false;
  await pending.sauna.turnOn();
  await pending.sauna.turnOff();
  assert.deepEqual(pending.cloud.sent, [{ active: 1 }, { active: 0 }]);

  const plain = await setup({ dehumEn: 0 });
  await plain.sauna.turnOff();
  assert.deepEqual(plain.cloud.sent, [{ active: 0 }]);
});

async function drying(statusCodes = 12) {
  const all = await setup({ active: 1, dehumEn: 1, statusCodes });
  Object.assign(all.cloud.reported, { active: 0 });
  all.sauna.applyState({ active: 0 }); // the session time ran out: no command was involved
  await keepHeating(all.sauna, 70);
  assert.deepEqual([all.sauna.isOn, all.sauna.isDrying], [false, true]);
  assert.deepEqual(all.cloud.sent, []);
  return all;
}
const later = (data: JsonObject) => frame(data, Date.now() + 1000);

test('the dehumidifier setting alone does not mean drying', async () => {
  const { sauna } = await setup({ active: 1, dehumEn: 1 });
  sauna.applyTelemetry(frame({ heatOn: true, temperature: 80 }));
  assert.deepEqual([sauna.isOn, sauna.isDrying], [true, false]);
  sauna.applyState({ active: 0 });
  assert.deepEqual([sauna.isOn, sauna.isDrying], [false, false]);
});

test('starting from Home while drying: accepted', async () => {
  const { cloud, sauna } = await drying();
  await sauna.turnOn();
  assert.deepEqual(cloud.sent, [{ active: 1 }]);
  assert.deepEqual([sauna.isOn, sauna.isDrying], [true, false]);
  sauna.applyState({ active: 1 });
  sauna.applyTelemetry(later({ heatOn: true, temperature: 41 }));
  assert.deepEqual([sauna.isOn, sauna.isDrying], [true, false]);
});

test('starting from Home while drying: refused by our check, or ignored by the panel', async () => {
  const refused = await drying(4);
  await assert.rejects(refused.sauna.turnOn(), /remote use is not switched on.*drying/);
  assert.deepEqual(refused.cloud.sent, []);
  assert.deepEqual([refused.sauna.isOn, refused.sauna.isDrying], [false, true]);

  const ignored = await drying();
  ignored.cloud.obeys = false;
  await ignored.sauna.turnOn();
  await until(() => ignored.cloud.sent.length === 2, 'the cancel');
  assert.deepEqual([ignored.sauna.isOn, ignored.sauna.isDrying], [false, true]);
});

test('starting at the panel or in the app while drying, also when the state gets lost', async () => {
  const reported = await drying();
  reported.sauna.applyState({ active: 1 });
  assert.deepEqual([reported.sauna.isOn, reported.sauna.isDrying], [true, false]);

  const { sauna, logs } = await drying();
  sauna.applyTelemetry(later({ heatOn: true, temperature: 76 }));
  assert.deepEqual([sauna.isOn, sauna.isDrying], [true, false]);
  sauna.applyTelemetry(frame({ heatOn: true, temperature: 69 }, Date.now() + 2000)); // the door was opened
  assert.deepEqual([sauna.isOn, sauna.isDrying], [true, false]);
  assert.ok(logs.some((line) => /no longer looks like drying/.test(line)));
});

test('changing the dehumidifier setting while drying changes nothing', async () => {
  const { sauna } = await drying();
  await sauna.setToggle('dehumEn', false);
  sauna.applyTelemetry(later({ heatOn: true }));
  assert.deepEqual([sauna.isOn, sauna.isDrying], [false, true]);
});

test('heat that goes on past the interval is shown as on, and "off" does not hide it again', async () => {
  const { cloud, sauna } = await drying();
  await sleep(220);
  sauna.changed(); // the poll calls this
  assert.deepEqual([sauna.isOn, sauna.isDrying], [true, false]);
  await sauna.turnOff();
  assert.deepEqual(cloud.sent, [{ active: 0 }]);
  await sleep(50);
  let at = Date.now() + 5000;
  sauna.applyTelemetry(frame({ heatOn: true }, at));
  await sleep(10);
  sauna.applyTelemetry(frame({ heatOn: true }, ++at));
  assert.deepEqual([sauna.isOn, sauna.isDrying], [true, false]);
});

test('drying is recognised again after a Homebridge restart', async () => {
  const { sauna } = await setup({ active: 0, dehumEn: 1 });
  await keepHeating(sauna, 41);
  assert.deepEqual([sauna.isOn, sauna.isDrying], [false, true]);
  sauna.applyTelemetry(later({ heatOn: false })); // stopped at the panel
  assert.deepEqual([sauna.isOn, sauna.isDrying], [false, false]);
});

test('an "off" is not forgotten when a start is refused while it is still unconfirmed', async () => {
  const { cloud, sauna, logs } = await setup({ active: 1 });
  cloud.obeys = false;
  await sauna.turnOff();
  cloud.reported.statusCodes = 14;
  await assert.rejects(sauna.turnOn(), /door is open/);
  await until(() => sauna.isOn, 'on to show again');
  await until(() => logs.some((line) => /MAY STILL BE ON/.test(line)), 'the final error');
  assert.ok(cloud.sent.length >= 3 && cloud.sent.every((command) => command.active === 0), JSON.stringify(cloud.sent));
});

test('an "off" that could not be sent is still sent after a start is refused', async () => {
  const { cloud, sauna } = await setup({ active: 1 });
  cloud.onRead = cloud.onSend = () => {
    throw new Error('offline');
  };
  await assert.rejects(sauna.turnOff(), /offline/);
  await assert.rejects(sauna.turnOn(), /could not be checked/);
  cloud.onRead = cloud.onSend = undefined;
  await until(() => cloud.reported.active === 0, 'the repeated off');
});

test('starting again before "off" is confirmed sends a start and does not stay shown as off', async () => {
  const { cloud, sauna } = await setup({ active: 1 });
  cloud.obeys = false;
  await sauna.turnOff();
  await sauna.turnOn();
  assert.equal(sauna.isOn, true);
  await sleep(200);
  assert.equal(sauna.isOn, true);
  assert.deepEqual(cloud.sent, [{ active: 0 }, { active: 1 }]);
});

test('a state without door status does not reuse the old one for a start', async () => {
  const { cloud, sauna } = await setup();
  delete cloud.reported.statusCodes;
  await assert.rejects(sauna.turnOn(), /does not report/);
  assert.equal(sauna.doorOpen, undefined);
  assert.deepEqual(cloud.sent, []);
});

test('a state without on or off neither allows a start nor confirms an "off"', async () => {
  const { cloud, sauna, logs } = await setup();
  delete cloud.reported.active;
  cloud.obeys = false;
  await assert.rejects(sauna.turnOn(), /could not be checked/);
  await sauna.turnOff();
  await until(() => logs.some((line) => /MAY STILL BE ON/.test(line)), 'the final error');
});

test('an older answer that comes in first does not hide the newer one', async () => {
  const { cloud, sauna } = await setup();
  // The poll was answered with the door still closed; the start check then reads that it is open.
  const answers = [{ ...IDLE, wait: 20 }, { ...IDLE, statusCodes: 14, wait: 40 }];
  cloud.getDeviceState = async () => {
    const { wait, ...state } = answers.shift()!;
    await sleep(wait);
    return state;
  };
  const poll = sauna.refresh();
  await assert.rejects(sauna.turnOn(), /door is open/);
  await poll;
  assert.deepEqual(cloud.sent, []);
});

test('a start check whose answer was overtaken by a push reads again', async () => {
  const { cloud, sauna } = await setup();
  let reads = 0;
  cloud.onRead = async () => {
    reads += 1;
    if (reads === 1) {
      cloud.reported.statusCodes = 14;
      sauna.applyState({ light: 1 });
    }
  };
  await assert.rejects(sauna.turnOn(), /door is open/);
  assert.equal(reads, 2);
});

test('one frame dated in the future does not block the ones after it', async () => {
  const { sauna } = await setup();
  sauna.applyTelemetry(frame({ temperature: 20 }, Date.now() + 86_400_000));
  sauna.applyTelemetry(frame({ temperature: 25 }));
  assert.equal(sauna.temperature, 25);
});

test('"off" during or after a failed start also catches a start that arrives late', async () => {
  for (const pressOffDuringStart of [true, false]) {
    const { cloud, sauna } = await setup();
    cloud.onSend = (payload) => {
      if (!payload.active) return undefined;
      if (pressOffDuringStart) return new Promise(() => undefined);
      throw new Error('connection lost');
    };
    const start = assert.rejects(sauna.turnOn());
    await sleep(5);
    await sauna.turnOff();
    await start;
    setTimeout(() => (cloud.reported.active = 1), 45); // after the first check, before the second
    await sleep(150);
    assert.equal(cloud.reported.active, 0, `during the start: ${pressOffDuringStart}`);
  }
});

test('when the state is wrong about "off", only the measurements confirm an "off"', async () => {
  const { cloud, sauna, logs } = await setup();
  let at = Date.now();
  let heatOn = true;
  const measure = (): void => sauna.applyTelemetry(frame({ heatOn, temperature: 70 }, ++at));
  measure();
  await sleep(50);
  measure();
  await sleep(5);
  measure();
  assert.equal(sauna.isOn, true);
  const timer = setInterval(measure, 5);
  try {
    await sauna.turnOff();
    await sleep(50);
    assert.equal(sauna.isOn, true, 'still heating, so still on');
    assert.ok(cloud.sent.length >= 2, '"off" is sent again');
    heatOn = false;
    await sleep(50);
    const { length } = cloud.sent;
    assert.equal(sauna.isOn, false);
    await sleep(80);
    assert.equal(cloud.sent.length, length, 'no more once the heat is off');
    assert.ok(!logs.some((line) => /MAY STILL BE ON/.test(line)));
  } finally {
    clearInterval(timer);
  }
});

test('ready: ignores the status of an earlier session', async () => {
  const { sauna } = await setup({ active: 1, statusCodes: 12 | 32 });
  assert.equal(sauna.ready, true);
  sauna.applyState({ active: 0 });
  sauna.applyState({ active: 1 });
  assert.equal(sauna.ready, false);
  sauna.applyState({ statusCodes: 12 | 32 });
  assert.equal(sauna.ready, true);
});

test('a remote start is not offered while a failed one is being cancelled', async () => {
  const { cloud, sauna } = await setup();
  cloud.onSend = (payload) => {
    if (payload.active) throw new Error('connection lost');
  };
  await assert.rejects(sauna.turnOn());
  assert.equal(sauna.canStartRemotely, false);
  let shown: boolean | undefined;
  sauna.on('change', () => (shown = sauna.canStartRemotely));
  await sleep(120);
  assert.equal(shown, true, 'offered again, and HomeKit is told');
});

test('a burst of setting changes is checked once', async () => {
  const { cloud, sauna } = await setup();
  const { reads } = cloud;
  for (let target = 70; target < 80; target += 1) await sauna.setTargetTemperature(target);
  await sleep(120);
  assert.equal(cloud.reads, reads + 1);
});
