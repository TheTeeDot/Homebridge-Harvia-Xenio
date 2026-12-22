import type { API, Characteristic, CharacteristicValue, PlatformAccessory, Service, WithUUID } from 'homebridge';
import { errorText } from './api/errors.js';
import { MAX_SESSION_MINUTES, type Sauna, type SaunaLog, type ToggleKey } from './sauna.js';
import { MAX_TARGET_TEMP, MIN_TARGET_TEMP, type FeatureKey } from './settings.js';

export type AccessoryKind = 'thermostat' | FeatureKey;

export const ACCESSORY_LABELS: Record<AccessoryKind, string> = {
  thermostat: 'Heater',
  temperatureSensor: 'Temperature',
  doorSensor: 'Door',
  readySensor: 'Ready',
  remoteStartSensor: 'Remote Start',
  sessionTimer: 'Session Timer',
  light: 'Light',
  fan: 'Fan',
  steamer: 'Steamer',
  humiditySensor: 'Humidity',
  aroma: 'Aroma',
  dehumidifier: 'Dehumidifier',
  autoLight: 'Auto Light',
  autoFan: 'Auto Fan',
  powerSwitch: 'Power',
};

type Read = () => CharacteristicValue | undefined;
type Write = (value: CharacteristicValue) => Promise<void>;

/** Connects one HomeKit accessory to a sauna. */
export class SaunaAccessory {
  private readonly updates: (() => void)[] = [];

  constructor(
    private readonly api: API,
    private readonly log: SaunaLog,
    private readonly accessory: PlatformAccessory,
    private readonly sauna: Sauna,
    kind: AccessoryKind,
    /** Whether the Dehumidifier accessory is there to show that the sauna is drying. */
    private readonly showsDrying: boolean,
  ) {
    const { Service: S, Characteristic: C } = api.hap;
    accessory.getService(S.AccessoryInformation)
      ?.setCharacteristic(C.Manufacturer, 'Harvia')
      .setCharacteristic(C.Model, 'Xenio WiFi')
      .setCharacteristic(C.SerialNumber, `${sauna.id}-${kind}`);
    this.build(kind);
    const refresh = (): void => this.updates.forEach((update) => update());
    sauna.on('change', refresh);
    refresh();
  }

  private build(kind: AccessoryKind): void {
    const { Service: S, Characteristic: C } = this.api.hap;
    const { sauna } = this;
    switch (kind) {
      case 'thermostat': {
        const service = this.service(S.Thermostat);
        const { OFF, HEAT } = C.TargetHeatingCoolingState;
        // Widen the ranges first: HomeKit's defaults stop far below sauna heat.
        service.getCharacteristic(C.CurrentTemperature).setProps({ minValue: -50, maxValue: 150 });
        this.bind(service, C.TargetHeatingCoolingState, () => (sauna.isOn ? HEAT : OFF),
          (value) => (value === HEAT ? sauna.turnOn() : sauna.turnOff()), { validValues: [OFF, HEAT] });
        // Drying is shown by the Dehumidifier accessory. Without it, the heat has to show here:
        // the mode is Off, but the heater is running.
        this.bind(service, C.CurrentHeatingCoolingState,
          () => (sauna.isOn || (sauna.isDrying && !this.showsDrying) ? HEAT : OFF));
        this.bind(service, C.CurrentTemperature, () => sauna.temperature);
        this.bind(service, C.TargetTemperature, () => {
          const target = sauna.number('targetTemp');
          return target === undefined ? undefined : Math.min(MAX_TARGET_TEMP, Math.max(MIN_TARGET_TEMP, target));
        }, (value) => sauna.setTargetTemperature(Number(value)),
        { minValue: MIN_TARGET_TEMP, maxValue: MAX_TARGET_TEMP, minStep: 0.1 });
        break;
      }
      case 'powerSwitch':
        this.bind(this.service(S.Switch), C.On, () => sauna.isOn,
          (value) => (value ? sauna.turnOn() : sauna.turnOff()));
        break;
      case 'temperatureSensor':
        this.bind(this.service(S.TemperatureSensor), C.CurrentTemperature, () => sauna.temperature,
          undefined, { minValue: -50, maxValue: 150 });
        break;
      case 'humiditySensor':
        this.bind(this.service(S.HumiditySensor), C.CurrentRelativeHumidity, () => this.humidity());
        break;
      case 'doorSensor':
        this.bind(this.service(S.ContactSensor), C.ContactSensorState, () => {
          if (sauna.doorOpen === undefined) return undefined;
          return sauna.doorOpen ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED;
        });
        break;
      case 'readySensor': {
        // Version 0.1.0 used an occupancy sensor; remove it from a cached accessory.
        const old = this.accessory.getService(S.OccupancySensor);
        if (old) this.accessory.removeService(old);
        // Open means ready, so that Home's "opened" notification is the one that matters.
        const { CONTACT_DETECTED, CONTACT_NOT_DETECTED } = C.ContactSensorState;
        this.bind(this.service(S.ContactSensor), C.ContactSensorState,
          () => (sauna.ready ? CONTACT_NOT_DETECTED : CONTACT_DETECTED));
        break;
      }
      case 'remoteStartSensor':
        // Open means that it can be started, to match the Ready sensor.
        this.bind(this.service(S.ContactSensor), C.ContactSensorState, () => {
          if (sauna.canStartRemotely === undefined) return undefined;
          return sauna.canStartRemotely ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED;
        });
        break;
      case 'sessionTimer':
        this.buildSessionTimer();
        break;
      case 'light':
        this.bindToggle(this.service(S.Lightbulb), C.On, 'light');
        break;
      case 'fan':
        this.bindToggle(this.service(S.Fanv2), C.Active, 'fan');
        break;
      case 'steamer':
        this.buildSteamer();
        break;
      case 'aroma':
        this.bindToggle(this.service(S.Switch), C.On, 'aromaEn');
        break;
      case 'dehumidifier':
        this.buildDehumidifier();
        break;
      case 'autoLight':
        this.bindToggle(this.service(S.Switch), C.On, 'autoLight');
        break;
      case 'autoFan':
        this.bindToggle(this.service(S.Switch), C.On, 'autoFan');
        break;
    }
  }

  /** A valve is the only HomeKit service with a duration. It can stop the heater, never start it. */
  private buildSessionTimer(): void {
    const { Service: S, Characteristic: C } = this.api.hap;
    const { sauna } = this;
    const service = this.service(S.Valve);
    service.setCharacteristic(C.ValveType, C.ValveType.GENERIC_VALVE);
    this.bind(service, C.Active, () => (sauna.isOn ? 1 : 0), async (value) => {
      if (value === 0) return sauna.turnOff();
      if (!sauna.isOn) throw new Error('The session timer cannot start the sauna. Use the Heater accessory.');
    });
    this.bind(service, C.InUse, () => (sauna.isOn ? 1 : 0));
    this.bind(service, C.SetDuration, () => {
      const minutes = sauna.number('onTime');
      return minutes === undefined ? undefined : Math.min(MAX_SESSION_MINUTES, Math.max(0, minutes)) * 60;
    }, (value) => sauna.setSessionMinutes(Number(value) / 60), { minValue: 0, maxValue: MAX_SESSION_MINUTES * 60 });
    this.bind(service, C.RemainingDuration, () => Math.min(86_400, sauna.remainingSeconds),
      undefined, { minValue: 0, maxValue: 86_400 });
  }

  private buildSteamer(): void {
    const { Service: S, Characteristic: C } = this.api.hap;
    const { sauna } = this;
    const service = this.service(S.HumidifierDehumidifier);
    const { HUMIDIFIER } = C.TargetHumidifierDehumidifierState;
    const { INACTIVE, HUMIDIFYING } = C.CurrentHumidifierDehumidifierState;
    this.bindToggle(service, C.Active, 'steamEn');
    this.bind(service, C.TargetHumidifierDehumidifierState, () => HUMIDIFIER, async () => undefined,
      { validValues: [HUMIDIFIER] });
    this.bind(service, C.CurrentHumidifierDehumidifierState, () => (sauna.toggle('steamEn') ? HUMIDIFYING : INACTIVE));
    this.bind(service, C.CurrentRelativeHumidity, () => this.humidity());
    this.bind(service, C.RelativeHumidityHumidifierThreshold, () => {
      const target = sauna.number('targetRh');
      return target === undefined ? undefined : Math.min(100, Math.max(0, target));
    }, (value) => sauna.setTargetHumidity(Number(value)));
  }

  /** Active is the panel's setting; the current state tells whether it is drying right now. */
  private buildDehumidifier(): void {
    const { Service: S, Characteristic: C } = this.api.hap;
    const { sauna } = this;
    // Version 0.1.0 used a switch; remove it from a cached accessory.
    const old = this.accessory.getService(S.Switch);
    if (old) this.accessory.removeService(old);
    const service = this.service(S.HumidifierDehumidifier);
    const { DEHUMIDIFIER } = C.TargetHumidifierDehumidifierState;
    const { INACTIVE, IDLE, DEHUMIDIFYING } = C.CurrentHumidifierDehumidifierState;
    this.bindToggle(service, C.Active, 'dehumEn');
    this.bind(service, C.TargetHumidifierDehumidifierState, () => DEHUMIDIFIER, async () => undefined,
      { validValues: [DEHUMIDIFIER] });
    this.bind(service, C.CurrentHumidifierDehumidifierState, () => {
      if (sauna.isDrying) return DEHUMIDIFYING;
      return sauna.toggle('dehumEn') ? IDLE : INACTIVE;
    });
    this.bind(service, C.CurrentRelativeHumidity, () => this.humidity());
  }

  private humidity(): number | undefined {
    const value = this.sauna.humidity;
    return value === undefined ? undefined : Math.min(100, Math.max(0, value));
  }

  private service(type: WithUUID<new (displayName?: string) => Service>): Service {
    return this.accessory.getService(type as unknown as WithUUID<typeof Service>)
      ?? this.accessory.addService(new type(this.accessory.displayName));
  }

  private bindToggle(service: Service, type: WithUUID<new () => Characteristic>, key: ToggleKey): void {
    const asNumber = type.UUID === this.api.hap.Characteristic.Active.UUID;
    this.bind(service, type, () => {
      const on = this.sauna.toggle(key);
      return on === undefined || !asNumber ? on : Number(on);
    }, (value) => this.sauna.setToggle(key, Boolean(value)));
  }

  /** Show unknown and outdated values as "No Response", never as "off" or a guess. */
  private bind(
    service: Service, type: WithUUID<new () => Characteristic>, read: Read, write?: Write,
    props?: Parameters<Characteristic['setProps']>[0],
  ): void {
    const { HapStatusError, HAPStatus } = this.api.hap;
    const noResponse = (): Error => new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    const current = (): CharacteristicValue | undefined => (this.sauna.reachable ? read() : undefined);

    const characteristic = service.getCharacteristic(type);
    if (props) {
      // HomeKit's default value can lie outside our range, which HAP warns about.
      const lowest = props.validValues?.[0] ?? props.minValue;
      const { value } = characteristic;
      if (typeof lowest === 'number' && typeof value === 'number'
        && (value < lowest || props.validValues?.includes(value) === false)) characteristic.value = lowest;
      characteristic.setProps(props);
    }
    characteristic.onGet(() => {
      const value = current();
      if (value === undefined) throw noResponse();
      return value;
    });
    if (write) {
      characteristic.onSet(async (value) => {
        try {
          await write(value);
        } catch (error) {
          this.log.warn(`${this.accessory.displayName}: ${errorText(error)}`);
          // Put the real value back, or Home keeps showing the one it asked for.
          setTimeout(update, 500);
          throw noResponse();
        }
      });
    }
    const update = (): void => {
      characteristic.updateValue(current() ?? noResponse());
    };
    this.updates.push(update);
  }
}
