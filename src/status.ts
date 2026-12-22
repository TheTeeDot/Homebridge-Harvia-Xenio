/**
 * Xenio `statusCodes` is a bit field. The meanings below were measured by the
 * ha-harvia-sauna community (issue #6 and discussion #21 of that project).
 */
const DOOR_OPEN = 1 << 1;
const REMOTE_ALLOWED = 1 << 3;
const TARGET_REACHED = 1 << 5;

export interface XenioStatus {
  doorOpen: boolean;
  remoteAllowed: boolean;
  targetReached: boolean;
}

export function decodeStatus(value: unknown): XenioStatus | undefined {
  const codes = toNumber(value);
  if (codes === undefined || !Number.isInteger(codes) || codes < 0) return undefined;
  return {
    doorOpen: (codes & DOOR_OPEN) !== 0,
    remoteAllowed: (codes & REMOTE_ALLOWED) !== 0,
    targetReached: (codes & TARGET_REACHED) !== 0,
  };
}

export function toNumber(value: unknown): number | undefined {
  if (typeof value === 'string' && value.trim() !== '') value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Unreadable values give undefined, never false: "off" must be something the cloud said. */
export function toBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value !== 0;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (['1', 'true', 'on'].includes(text)) return true;
    if (['0', 'false', 'off'].includes(text)) return false;
  }
  return undefined;
}

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** AppSync returns nested documents as JSON strings; accept both forms. */
export function parseObject(value: unknown): JsonObject | undefined {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return isObject(value) ? value : undefined;
}
