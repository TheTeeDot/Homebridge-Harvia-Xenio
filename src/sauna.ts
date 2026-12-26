import { EventEmitter } from 'node:events';
import type { SaunaCloud, Telemetry } from './api/client.js';
import { errorText } from './api/errors.js';
import { MAX_TARGET_TEMP, MIN_TARGET_TEMP } from './settings.js';
import { decodeStatus, toBool, toNumber, type JsonObject, type XenioStatus } from './status.js';

/** On/off settings in the Xenio state, by the name the cloud uses. */
export type ToggleKey = 'light' | 'fan' | 'steamEn' | 'aromaEn' | 'dehumEn' | 'autoLight' | 'autoFan';
type NumberKey = 'targetTemp' | 'targetRh' | 'onTime';
type SettingKey = ToggleKey | NumberKey;

const TOGGLES: readonly ToggleKey[] = ['light', 'fan', 'steamEn', 'aromaEn', 'dehumEn', 'autoLight', 'autoFan'];
const NUMBERS: readonly NumberKey[] = ['targetTemp', 'targetRh', 'onTime'];

/** These can produce heat, so switching them on goes through the start check. */
const HEATING_TOGGLES: ReadonlySet<ToggleKey> = new Set(['steamEn', 'dehumEn']);

/** The MyHarvia app keeps temperature + humidity at or below this; the cloud does not. */
const COMBI_LIMIT = 140;

/**
 * With the dehumidifier setting on, the panel follows every session with a
 * drying interval: 45 minutes with the heater at 40 °C. The Harvia manual says
 * that it cannot be stopped remotely. A cabin that warms up past this is not drying.
 */
const DRYING_MAX_TEMP = 50;
const DRYING_MAX_RISE = 5;
export const MAX_SESSION_MINUTES = 12 * 60;
const MAX_CLOCK_ERROR_MS = 5 * 60_000;

export interface SaunaOptions {
  requireDoorClosed: boolean;
  requireRemoteStart: boolean;
  readyTemperature: number | undefined;
  /** Older state than this is shown as "No Response". */
  staleAfterMs: number;
}

export const TIMINGS = {
  /** HomeKit gives up on a command after about 10 s. */
  commandDeadline: 8_000,
  /** Pushes may repeat the old value for a moment after a command. */
  settle: 10_000,
  startConfirm: 60_000,
  startRecheck: 15_000,
  offChecks: [10_000, 15_000, 30_000, 60_000, 120_000, 300_000],
  heatMismatch: 60_000,
  telemetryStale: 10 * 60_000,
  /** The heater also pauses at the target temperature, so only a longer pause means that it is off. */
  heatPause: 5 * 60_000,
  /** The interval takes 45 minutes; allow for late reports. */
  dryingMax: 55 * 60_000,
};
export type Timings = typeof TIMINGS;

export interface SaunaLog {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
}

/** A command that was not carried out, with a reason fit for the log. */
export class CommandRefused extends Error {}

/**
 * One sauna: the last known state, and the rules for changing it.
 *
 * Two rules come first. Never show "off" unless the cloud reported it, and
 * never leave a start behind that HomeKit showed as failed.
 */
export class Sauna extends EventEmitter<{ change: [] }> {
  name: string | undefined;

  private active: boolean | undefined;
  private status: XenioStatus | undefined;
  private statusCodes: unknown;
  /** When the status was last reported; 0 once a session started or ended without a new one. */
  private statusAt = 0;
  private readonly settings = new Map<SettingKey, boolean | number>();
  private readonly overrides = new Map<SettingKey, { value: boolean | number; until: number }>();
  private pushSeq = 0;
  private readSeq = 0;
  private lastReadUsed = 0;
  private lastStateAt = 0;

  private expectedActive: boolean | undefined;
  private powerSeq = 0;
  private starting: { promise: Promise<void>; abort: AbortController } | undefined;
  private offSince = Date.now();
  private onSince: number | undefined;
  /** An "off" is being sent or checked. Only a start that is really sent may end that. */
  private offPending = false;
  /** Whether the state went from "on" to "off" since the last off command. */
  private offConfirmed = false;
  /** Counts setting changes, so that a burst of them is followed by one check. */
  private changeSeq = 0;

  private frame: { data: JsonObject; receivedAt: number; timestamp: number | undefined } | undefined;
  private mismatchRechecked = false;
  private heatingDespiteOff = false;
  /** Since when the measurements report no heat. */
  private heatOffSince: number | undefined;
  private lowestSinceOff: number | undefined;
  /** The dehumidifier setting was on when the last session ended; changing it later does not matter. */
  private dryingPossible = false;
  private drying = false;
  /** This heat was found not to be drying. That holds until the heat stops. */
  private dryingRuledOut = false;
  /** A start was sent that neither the panel nor a later "off" has settled. */
  private startUnsettled = false;
  private readyLatched = false;

  private readonly timers = new Set<NodeJS.Timeout>();
  private disposed = false;

  constructor(
    readonly id: string,
    private readonly cloud: SaunaCloud,
    private readonly options: SaunaOptions,
    private readonly log: SaunaLog,
    private readonly timings: Timings = TIMINGS,
  ) {
    super();
  }

  // ── What HomeKit shows ───────────────────────────────────────────────

  /** False until the first state arrives, and again when it gets too old. */
  get reachable(): boolean {
    return this.active !== undefined && Date.now() - this.lastStateAt < this.options.staleAfterMs;
  }

  get isOn(): boolean {
    return this.expectedActive ?? (this.active === true || (this.isHeatingDespiteOff && !this.isDrying));
  }

  /** The heater runs for the panel's drying interval, not for a session. */
  get isDrying(): boolean {
    return this.drying && this.expectedActive === undefined && this.isHeatingDespiteOff;
  }

  get doorOpen(): boolean | undefined {
    return this.status?.doorOpen;
  }

  /**
   * Remote use is switched on at the panel and a start would pass the check.
   * False while the sauna is on, or not yet known to be off: there is nothing to start.
   */
  get canStartRemotely(): boolean | undefined {
    if (this.isOn || this.active !== false) return false;
    // A failed start may still arrive, and is being cancelled.
    if (this.startUnsettled && this.offPending) return false;
    // A push can renew the on/off state without the status, so the status has its own age.
    if (!this.status || Date.now() - this.statusAt >= this.options.staleAfterMs) return undefined;
    return this.status.remoteAllowed && !(this.options.requireDoorClosed && this.status.doorOpen);
  }

  get ready(): boolean {
    return this.isOn && this.readyLatched;
  }

  get temperature(): number | undefined {
    const frame = this.frame;
    if (!frame) return undefined;
    // While heating a frame arrives every 30 s or so; an old one would mislead.
    if (this.isOn && Date.now() - Math.max(frame.receivedAt, this.onSince ?? 0) > this.timings.telemetryStale) {
      return undefined;
    }
    return toNumber(frame.data.temperature);
  }

  get humidity(): number | undefined {
    return toNumber(this.frame?.data.humidity);
  }

  get remainingSeconds(): number {
    const minutes = toNumber(this.frame?.data.remainingTime);
    if (!this.isOn || minutes === undefined || !this.frame || !this.frameIsRecent()) return 0;
    const elapsed = (Date.now() - this.frame.receivedAt) / 1000;
    return Math.max(0, Math.round(minutes * 60 - elapsed));
  }

  toggle(key: ToggleKey): boolean | undefined {
    const value = this.setting(key);
    return typeof value === 'boolean' ? value : undefined;
  }

  number(key: NumberKey): number | undefined {
    const value = this.setting(key);
    return typeof value === 'number' ? value : undefined;
  }

  private setting(key: SettingKey): boolean | number | undefined {
    const override = this.overrides.get(key);
    return override && Date.now() < override.until ? override.value : this.settings.get(key);
  }

  /** Holds when the measurements stop coming: silence does not mean that the heater is off. */
  private get isHeatingDespiteOff(): boolean {
    return this.heatingDespiteOff && !this.heatHasEnded;
  }

  private get heatHasEnded(): boolean {
    return this.heatOffSince !== undefined && Date.now() - this.heatOffSince >= this.timings.heatPause;
  }

  // ── What the cloud reports ───────────────────────────────────────────

  /** Resolves to false when the answer was not used because a push arrived meanwhile. */
  async refresh(signal?: AbortSignal): Promise<boolean> {
    const pushes = this.pushSeq;
    const read = ++this.readSeq;
    const state = await this.cloud.getDeviceState(this.id, signal);
    if (toBool(state.active) === undefined) throw new Error('Harvia did not say whether the sauna is on or off');
    // A push that arrived meanwhile is newer than this answer, but may hold only some fields.
    if (pushes !== this.pushSeq) return false;
    // Answers can overtake each other. One that was asked for later is at least as new.
    if (read < this.lastReadUsed) return true;
    this.lastReadUsed = read;
    // This is the whole state, so a missing door status is unknown, not unchanged.
    if (!decodeStatus(state.statusCodes)) this.status = undefined;
    this.apply(state);
    return true;
  }

  /** Read the state for a decision about the heater: only an answer that was used will do. */
  private async readNow(signal?: AbortSignal): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      signal?.throwIfAborted();
      if (await this.refresh(signal)) return;
    }
    throw new Error('the state keeps changing');
  }

  /** Apply a pushed state, which may hold only some of the fields. */
  applyState(state: JsonObject): void {
    this.pushSeq += 1;
    this.apply(state);
  }

  private apply(state: JsonObject): void {
    if (typeof state.displayName === 'string' && state.displayName.trim() !== '') this.name = state.displayName.trim();

    for (const key of TOGGLES) this.applySetting(key, toBool(state[key]));
    for (const key of NUMBERS) this.applySetting(key, toNumber(state[key]));

    const status = decodeStatus(state.statusCodes);
    if (status) {
      this.status = status;
      this.statusCodes = state.statusCodes;
      this.statusAt = Date.now();
    }

    const active = toBool(state.active);
    if (active !== undefined) {
      // A session can end remote use, so a status from before the change says nothing about now.
      if (active !== this.active && !status) this.statusAt = 0;
      this.lastStateAt = Date.now();
      if (active) {
        this.heatingDespiteOff = false;
        this.mismatchRechecked = false;
        this.dryingRuledOut = false;
        this.startUnsettled = false;
      } else if (this.active !== false) {
        if (this.active === true) this.offConfirmed = true;
        this.offSince = Date.now();
        this.lowestSinceOff = undefined;
        this.dryingPossible = this.toggle('dehumEn') === true;
        this.dryingRuledOut = false;
      }
      this.active = active;
      if (this.expectedActive === active) this.expectedActive = undefined;
    }
    this.changed();
  }

  private applySetting(key: SettingKey, value: boolean | number | undefined): void {
    if (value === undefined) return;
    this.settings.set(key, value);
    if (this.overrides.get(key)?.value === value) this.overrides.delete(key);
  }

  applyTelemetry({ data, timestamp }: Telemetry): void {
    const last = this.frame?.timestamp;
    // The poll often returns a frame that a push already delivered.
    if (last !== undefined && timestamp !== undefined) {
      // One frame dated in the future must not block all that follow.
      const lastIsWrong = toMs(last) > Date.now() + MAX_CLOCK_ERROR_MS;
      if (timestamp === last || (timestamp < last && !lastIsWrong)) return;
    }
    const isLive = this.frame !== undefined;
    this.frame = { data: { ...this.frame?.data, ...data }, receivedAt: Date.now(), timestamp: timestamp ?? last };
    const temperature = toNumber(data.temperature);
    if (temperature !== undefined) this.lowestSinceOff = Math.min(temperature, this.lowestSinceOff ?? temperature);
    if (isLive) this.compareHeatWithState(toBool(data.heatOn));
    this.changed();
  }

  /**
   * A lost push can leave the state at "off" while the heater runs (seen by
   * ha-harvia-sauna). Read the state again; if it still says off while new
   * frames keep reporting heat, believe the heat.
   */
  private compareHeatWithState(heatOn: boolean | undefined): void {
    if (heatOn === true) this.heatOffSince = undefined;
    if (heatOn === false) {
      this.heatOffSince ??= Date.now();
      // A session that runs unnoticed may only be pausing at its target; classifyHeat() ends it later.
      if (!this.heatingDespiteOff || this.drying) this.forgetHeat();
    }
    if (heatOn !== true || this.active !== false || this.expectedActive !== undefined) return;
    if (Date.now() - this.offSince < this.timings.heatMismatch) return;
    if (!this.mismatchRechecked) {
      this.refresh().then(
        (used) => {
          this.mismatchRechecked = used;
        },
        (error: unknown) => this.log.debug(`Could not re-read the sauna state: ${errorText(error)}`),
      );
    } else if (!this.heatingDespiteOff) {
      this.heatingDespiteOff = true;
    }
  }

  private forgetHeat(): void {
    this.heatingDespiteOff = false;
    this.dryingRuledOut = false;
    this.mismatchRechecked = false;
  }

  /**
   * Heat while the state says off is either drying or a sauna that is running
   * unnoticed. Drying needs the setting to have been on when the session ended,
   * has to end in time, and must not warm the cabin up. Otherwise it is "on".
   */
  private classifyHeat(): void {
    if (this.heatingDespiteOff && this.heatHasEnded) this.forgetHeat();
    // Drying ends by itself, so without measurements it is over when its time is.
    if (this.drying && Date.now() - this.offSince > this.timings.dryingMax && this.frame
      && Date.now() - this.frame.receivedAt >= this.timings.telemetryStale) this.forgetHeat();
    if (this.active !== false || !this.isHeatingDespiteOff) {
      this.drying = false;
      return;
    }
    if (this.dryingRuledOut) return;
    const temperature = toNumber(this.frame?.data.temperature);
    const warmsUp = temperature !== undefined && this.lowestSinceOff !== undefined
      && temperature > DRYING_MAX_TEMP && temperature > this.lowestSinceOff + DRYING_MAX_RISE;
    const wasDrying = this.drying;
    this.drying = this.dryingPossible && !warmsUp && Date.now() - this.offSince <= this.timings.dryingMax;
    if (this.drying && !wasDrying) {
      this.log.info('The session is over and the sauna is drying: the heater runs at about 40 °C for up to 45 minutes. '
        + `Only the panel can stop this. ${this.snapshot()}`);
    } else if (!this.drying) {
      this.dryingRuledOut = true;
      this.log.warn('Harvia says the sauna is off, but it keeps reporting heat'
        + `${wasDrying ? ' that no longer looks like drying' : ''}. Showing it as on. ${this.snapshot()}`);
    }
  }

  /** What the cloud says, for working out how a real panel reports drying. */
  private snapshot(): string {
    const { heatOn, temperature, remainingTime } = this.frame?.data ?? {};
    return `(${JSON.stringify({ active: this.active, statusCodes: this.statusCodes, dehumEn: this.toggle('dehumEn'),
      heatOn, temperature, remainingTime })})`;
  }

  /** Update what follows from the state, then tell the accessories. */
  changed(): void {
    this.classifyHeat();
    if (this.isOn) {
      this.onSince ??= Date.now();
      if (!this.readyLatched && this.hasReachedReady()) {
        this.readyLatched = true;
        this.log.info('The sauna is ready.');
      }
    } else {
      this.onSince = undefined;
      this.readyLatched = false;
    }
    this.emit('change');
  }

  private hasReachedReady(): boolean {
    const fixed = this.options.readyTemperature;
    // The status of an earlier session (statusAt is 0) says nothing about this one.
    if (fixed === undefined && this.active === true && this.statusAt > 0 && this.status?.targetReached) return true;
    const threshold = fixed ?? this.number('targetTemp');
    const temperature = toNumber(this.frame?.data.temperature);
    // The last frame of yesterday's session must not count for today's.
    return threshold !== undefined && temperature !== undefined && this.frameIsRecent() && temperature >= threshold;
  }

  private frameIsRecent(): boolean {
    if (!this.frame) return false;
    const { timestamp, receivedAt } = this.frame;
    const sentAt = timestamp === undefined ? receivedAt : toMs(timestamp);
    return Date.now() - Math.min(sentAt, receivedAt) < this.timings.telemetryStale;
  }

  // ── Heater on and off ────────────────────────────────────────────────

  /** Start the heater, or throw. A start that fails is always cancelled. */
  turnOn(): Promise<void> {
    if (this.starting) return this.starting.promise;
    const abort = new AbortController();
    const promise = this.start(abort).finally(() => {
      this.starting = undefined;
    });
    this.starting = { promise, abort };
    return promise;
  }

  private async start(abort: AbortController): Promise<void> {
    const signal = this.deadline(abort);
    await this.checkStartAllowed(signal);
    signal.throwIfAborted(); // an "off" that came in meanwhile wins
    // Only now take over from an "off" that is still being checked: a refused start must not end that.
    const seq = ++this.powerSeq;
    const offWasPending = this.offPending;
    this.offPending = false;
    if (this.active && !offWasPending) {
      this.log.info('The sauna is already on.');
      this.changed();
      return;
    }
    this.startUnsettled = true;
    try {
      await this.send({ active: 1 }, signal);
      signal.throwIfAborted();
    } catch (error) {
      // The command may still reach the panel, even much later. HomeKit shows
      // a failure, so make sure that is what happens.
      if (seq === this.powerSeq) {
        this.log.warn('The start failed; sending "off" so that it cannot take effect later.');
        this.cancelStart();
      }
      throw error;
    }
    this.log.info('Start sent to the sauna.');
    this.expectedActive = true;
    this.changed();
    void this.confirmStart(seq);
  }

  private async confirmStart(seq: number): Promise<void> {
    let delay = this.timings.startConfirm;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!(await this.wait(delay)) || seq !== this.powerSeq || this.expectedActive === undefined) return;
      delay = this.timings.startRecheck;
      try {
        await this.readNow();
        break;
      } catch (error) {
        this.log.debug(`Could not check the start: ${errorText(error)}`);
      }
    }
    if (seq !== this.powerSeq || this.expectedActive === undefined) return;
    this.log.warn(
      'The sauna did not confirm the start, so it was cancelled. '
      + 'Check that remote use is switched on at the panel and that the panel is online.',
    );
    this.expectedActive = undefined;
    this.changed();
    this.cancelStart();
  }

  /** The failed start may arrive after this "off", so one look at the state is not enough. */
  private cancelStart(): void {
    this.offConfirmed = false;
    this.offPending = true;
    this.ensureOff(++this.powerSeq, false, 2);
  }

  /** Switch the heater off, or throw. Either way, keep at it until Harvia confirms. */
  async turnOff(): Promise<void> {
    const seq = ++this.powerSeq;
    const starting = this.starting;
    if (starting) {
      starting.abort.abort();
      await starting.promise.catch(() => undefined);
      if (seq !== this.powerSeq) return;
    }
    if (await this.isOffAlready()) {
      if (seq === this.powerSeq) this.offPending = false;
      this.changed();
      return;
    }
    if (seq !== this.powerSeq) return;
    this.offPending = true;
    this.expectedActive = undefined;
    this.offConfirmed = false;
    // The state said "off" while the heater ran, so only the measurements can confirm this "off".
    const stateIsWrong = this.isHeatingDespiteOff && !this.isDrying;
    if (!stateIsWrong) {
      this.heatingDespiteOff = false;
      this.mismatchRechecked = false;
    }
    this.offSince = Date.now();
    // No session is known to end here, so lasting heat must not pass for drying.
    if (this.active === false) this.dryingPossible = false;
    let sent = false;
    try {
      await this.send({ active: 0 }, this.deadline());
      sent = true;
      this.log.info('Off sent to the sauna.');
      if (seq === this.powerSeq && (this.active !== false || stateIsWrong)) this.expectedActive = false;
    } finally {
      // A start that was cut short may arrive after this "off", as in cancelStart().
      if (seq === this.powerSeq) this.ensureOff(seq, sent, this.startUnsettled ? 2 : 1, stateIsWrong);
      this.changed();
    }
  }

  /**
   * With the dehumidifier setting on, switching off starts the drying interval.
   * An "off" for a sauna that is off already (from a "good night" scene, say)
   * might do the same, so do not send it. In any doubt this returns false.
   */
  private async isOffAlready(): Promise<boolean> {
    const mayDry = (): boolean => this.toggle('dehumEn') !== false;
    const looksOff = (): boolean => this.active === false && !this.isOn && !this.startUnsettled;
    if (!mayDry() || !looksOff()) return false;
    const signal = AbortSignal.timeout(this.timings.commandDeadline / 4);
    try {
      await abortable(this.readNow(signal), signal);
    } catch {
      return false;
    }
    if (!mayDry() || !looksOff()) return false;
    this.log.info(this.isDrying
      ? 'The sauna is drying. Harvia does not let this be stopped remotely; press the heater button on the panel.'
      : 'The sauna is off already.');
    return true;
  }

  private ensureOff(seq: number, sent: boolean, minimumChecks: number, needsMeasurement = false): void {
    void this.offLoop(seq, sent, minimumChecks, needsMeasurement)
      .catch((error: unknown) => this.log.error(errorText(error)))
      .finally(() => {
        if (seq !== this.powerSeq) return;
        this.offPending = false;
        this.changed();
      });
  }

  private async offLoop(seq: number, sent: boolean, minimumChecks: number, needsMeasurement: boolean): Promise<void> {
    const startedAt = Date.now();
    const measuredOff = (): boolean =>
      this.frame !== undefined && this.frame.receivedAt >= startedAt && this.heatHasEnded;
    const isCurrent = (): boolean => seq === this.powerSeq && !this.disposed;
    const sendOff = async (): Promise<void> => {
      try {
        await this.send({ active: 0 }, this.deadline());
        sent = true;
      } catch (error) {
        this.log.warn(`Could not send "off" yet: ${errorText(error)}`);
      }
    };
    let offReports = 0;
    if (!sent) await sendOff();
    for (const delay of this.timings.offChecks) {
      if (!(await this.wait(delay)) || !isCurrent()) return;
      let checked = false;
      try {
        await this.readNow();
        checked = true;
      } catch (error) {
        this.log.debug(`Could not check that the sauna is off: ${errorText(error)}`);
      }
      if (!isCurrent()) return;
      // From here on show what Harvia reports, not what was asked for.
      this.expectedActive = undefined;
      this.changed();
      // offConfirmed and on again means that someone started it at the panel.
      if (sent && this.offConfirmed && this.active) return;
      if (sent && checked && this.active === false && (!needsMeasurement || measuredOff())) {
        offReports += 1;
        if (offReports >= minimumChecks) {
          this.startUnsettled = false;
          return;
        }
        continue;
      }
      this.log.warn('The sauna has not confirmed "off"; sending it again.');
      await sendOff();
    }
    if (!isCurrent()) return;
    const drying = this.toggle('dehumEn')
      ? ' It may only be drying (dehumidifier setting), but this could not be told apart from a session.'
      : '';
    this.log.error(`THE SAUNA MAY STILL BE ON. It did not confirm "off". Check it at the panel.${drying} ${this.snapshot()}`);
  }

  /**
   * The cloud does not check that a start is safe, so look at the current
   * state first. Anything that cannot be read counts as unsafe.
   */
  private async checkStartAllowed(signal: AbortSignal): Promise<void> {
    try {
      await abortable(this.readNow(signal), signal);
    } catch (error) {
      throw new CommandRefused(`Not started: the sauna's state could not be checked (${errorText(error)}).`);
    }
    if (this.active && !this.offPending) return;
    const { requireDoorClosed, requireRemoteStart } = this.options;
    if ((requireDoorClosed || requireRemoteStart) && !this.status) {
      throw new CommandRefused('Not started: the sauna does not report its door and remote-use status.');
    }
    if (requireDoorClosed && this.status?.doorOpen) {
      throw new CommandRefused('Not started: the sauna door is open.');
    }
    if (requireRemoteStart && !this.status?.remoteAllowed) {
      throw new CommandRefused(
        `Not started: remote use is not switched on.${this.isDrying ? ' The sauna is drying; stop that at the panel first.' : ''}`
        + ' With the heater off, hold the heater button on the panel for 3 seconds.',
      );
    }
  }

  // ── Other settings ───────────────────────────────────────────────────

  async setToggle(key: ToggleKey, on: boolean): Promise<void> {
    const signal = this.deadline();
    if (on && HEATING_TOGGLES.has(key)) await this.checkStartAllowed(signal);
    await this.change({ [key]: on ? 1 : 0 }, new Map([[key, on]]), signal);
  }

  async setTargetTemperature(requested: number): Promise<void> {
    const target = Math.min(MAX_TARGET_TEMP, Math.max(MIN_TARGET_TEMP, wholeDegrees(requested, this.number('targetTemp'))));
    const changes = new Map<SettingKey, number>([['targetTemp', target]]);
    const humidity = this.number('targetRh') ?? 0;
    if (humidity > 0 && target + humidity > COMBI_LIMIT) {
      changes.set('targetRh', COMBI_LIMIT - target);
      this.log.info(`Lowering the target humidity to ${COMBI_LIMIT - target}% to suit ${target} °C.`);
    }
    await this.change(Object.fromEntries(changes), changes);
  }

  async setTargetHumidity(requested: number): Promise<void> {
    const temperature = this.number('targetTemp');
    if (temperature === undefined) throw new CommandRefused('The target temperature is not known yet.');
    const limit = Math.min(100, COMBI_LIMIT - temperature);
    const target = Math.round(Math.min(limit, Math.max(0, requested)));
    await this.change({ targetRh: target }, new Map([['targetRh', target]]));
  }

  /** The Xenio only keeps whole hours. */
  async setSessionMinutes(requested: number): Promise<void> {
    const minutes = Math.min(MAX_SESSION_MINUTES, Math.max(60, Math.round(requested / 60) * 60));
    await this.change({ onTime: minutes }, new Map([['onTime', minutes]]));
  }

  private async change(
    payload: JsonObject, values: Map<SettingKey, boolean | number>, signal = this.deadline(),
  ): Promise<void> {
    await this.send(payload, signal);
    const until = Date.now() + this.timings.settle;
    for (const [key, value] of values) this.overrides.set(key, { value, until });
    this.changed();
    const seq = ++this.changeSeq;
    void this.wait(this.timings.settle + 50).then(async (elapsed) => {
      if (elapsed && seq === this.changeSeq) await this.refresh();
    }).catch((error: unknown) => {
      this.log.debug(`Could not check the change: ${errorText(error)}`);
      this.changed();
    });
  }

  // ── Helpers ──────────────────────────────────────────────────────────

  private send(payload: JsonObject, signal: AbortSignal): Promise<void> {
    return abortable(this.cloud.requestStateChange(this.id, payload, signal), signal);
  }

  private deadline(abort?: AbortController): AbortSignal {
    const timeout = AbortSignal.timeout(this.timings.commandDeadline);
    return abort ? AbortSignal.any([abort.signal, timeout]) : timeout;
  }

  /** Resolves to false when the plugin shuts down meanwhile. */
  private wait(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.disposed) return resolve(false);
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        resolve(!this.disposed);
      }, ms);
      this.timers.add(timer);
    });
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}

/** Harvia sends milliseconds; accept seconds as well. */
function toMs(timestamp: number): number {
  return timestamp < 1e11 ? timestamp * 1000 : timestamp;
}

/** Stop waiting when the time is up, even where the work itself cannot be stopped. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => reject(new Error('Harvia did not answer in time'));
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Round to the whole degrees that the heater takes. In Fahrenheit one step is
 * less than 1 °C and can round back to the current target, so move by one
 * degree in the direction that was asked for (rule from ha-harvia-sauna).
 */
export function wholeDegrees(requested: number, current: number | undefined): number {
  const rounded = Math.round(requested);
  if (current === undefined || rounded !== Math.round(current) || Math.abs(requested - current) < 0.25) return rounded;
  return rounded + (requested > current ? 1 : -1);
}
