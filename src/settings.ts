export const PLUGIN_NAME = 'homebridge-harvia-xenio';
export const PLATFORM_NAME = 'HarviaXenio';

export const MIN_TARGET_TEMP = 40;
export const MAX_TARGET_TEMP = 110;

export interface Settings {
  username: string;
  password: string;
  pollSeconds: number;
  requireDoorClosed: boolean;
  requireRemoteStart: boolean;
  /** Fixed "ready" temperature, or undefined to use the target temperature. */
  readyTemperature: number | undefined;
  features: Record<FeatureKey, boolean>;
}

/** Accessories that can be switched on or off, with their defaults. */
export const FEATURE_DEFAULTS = {
  temperatureSensor: true,
  doorSensor: true,
  readySensor: true,
  remoteStartSensor: true,
  sessionTimer: true,
  light: true,
  fan: false,
  steamer: false,
  humiditySensor: false,
  aroma: false,
  dehumidifier: false,
  autoLight: false,
  autoFan: false,
  powerSwitch: false,
} as const;

export type FeatureKey = keyof typeof FEATURE_DEFAULTS;

function clampedNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Read the platform config defensively: it may have been edited by hand. */
export function parseSettings(config: Record<string, unknown>): Settings {
  const bool = (key: string, fallback: boolean): boolean => {
    const value = config[key];
    return typeof value === 'boolean' ? value : fallback;
  };
  const features = {} as Record<FeatureKey, boolean>;
  for (const key of Object.keys(FEATURE_DEFAULTS) as FeatureKey[]) {
    features[key] = bool(key, FEATURE_DEFAULTS[key]);
  }
  const ready = config.readyTemperature;
  return {
    username: typeof config.username === 'string' ? config.username.trim() : '',
    password: typeof config.password === 'string' ? config.password : '',
    pollSeconds: clampedNumber(config.pollSeconds, 60, 30, 600),
    requireDoorClosed: bool('requireDoorClosed', true),
    requireRemoteStart: bool('requireRemoteStart', true),
    readyTemperature: ready === undefined || ready === null || ready === ''
      ? undefined
      : clampedNumber(ready, 0, 30, MAX_TARGET_TEMP) || undefined,
    features,
  };
}
