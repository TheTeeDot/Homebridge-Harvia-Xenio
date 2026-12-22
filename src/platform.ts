import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import { ACCESSORY_LABELS, SaunaAccessory, type AccessoryKind } from './accessories.js';
import { HarviaClient, parseTelemetry } from './api/client.js';
import { errorText } from './api/errors.js';
import { RealtimeFeed } from './api/realtime.js';
import { Sauna } from './sauna.js';
import { FEATURE_DEFAULTS, parseSettings, PLATFORM_NAME, PLUGIN_NAME, type FeatureKey, type Settings } from './settings.js';
import { isObject, parseObject, type JsonObject } from './status.js';

const MAX_RETRY_MS = 5 * 60_000;

interface Context {
  deviceId?: string;
  kind?: AccessoryKind;
}

export class HarviaXenioPlatform implements DynamicPlatformPlugin {
  private readonly settings: Settings;
  private readonly client: HarviaClient;
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly saunas = new Map<string, Sauna>();
  private feeds: RealtimeFeed[] = [];
  private timer: NodeJS.Timeout | undefined;
  private failures = 0;
  private stopped = false;

  constructor(
    private readonly log: Logging,
    config: PlatformConfig,
    private readonly api: API,
    client?: HarviaClient,
  ) {
    this.settings = parseSettings(config);
    this.client = client ?? new HarviaClient(this.settings.username, this.settings.password);
    api.on('didFinishLaunching', () => this.launch());
    api.on('shutdown', () => this.shutdown());
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
  }

  private launch(): void {
    // Take over cached accessories before the first login, so that they show
    // "No Response" instead of whatever they showed before the restart.
    const ids = [...this.cached.values()].map((accessory) => (accessory.context as Context).deviceId);
    for (const id of new Set(ids)) {
      if (id) this.addSauna(id);
    }
    if (!this.settings.username || !this.settings.password) {
      this.log.error('Enter your MyHarvia email and password in the plugin settings.');
      return;
    }
    void this.poll();
  }

  private shutdown(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.feeds.forEach((feed) => feed.stop());
    this.saunas.forEach((sauna) => sauna.dispose());
  }

  /** Runs for as long as the plugin does. It also finds the saunas and recovers from outages. */
  private async poll(): Promise<void> {
    try {
      // An outage must not stop known saunas from being read, so look for new ones last.
      const results = await Promise.all([...this.saunas.values()].map((sauna) => this.pollSauna(sauna)));
      if (this.feeds.length === 0) {
        await this.discover();
        this.startFeeds();
      }
      const problem = results.find((result) => result !== undefined);
      if (problem) throw problem;
      if (this.failures > 0) this.log.info('Connected to Harvia again.');
      this.failures = 0;
    } catch (error) {
      this.failures += 1;
      const message = `Harvia connection problem: ${errorText(error)}`;
      if (this.failures === 1 || this.failures % 30 === 0) this.log.warn(message);
      else this.log.debug(message);
    }
    this.saunas.forEach((sauna) => sauna.changed()); // lets outdated values turn into "No Response"
    if (this.stopped) return;
    const interval = this.settings.pollSeconds * 1000;
    const delay = this.feeds.length > 0 ? interval : Math.min(10_000 * 2 ** Math.min(this.failures, 6), MAX_RETRY_MS);
    this.timer = setTimeout(() => void this.poll(), delay);
  }

  private async pollSauna(sauna: Sauna): Promise<Error | undefined> {
    const results = await Promise.allSettled([
      sauna.refresh(),
      this.client.getLatestData(sauna.id).then((telemetry) => telemetry && sauna.applyTelemetry(telemetry)),
    ]);
    const failed = results.find((result) => result.status === 'rejected');
    return failed && new Error(errorText(failed.reason));
  }

  private async discover(): Promise<void> {
    const ids = await this.client.getDeviceIds();
    if (ids.length === 0) throw new Error('no saunas found in this MyHarvia account');
    let found = 0;
    let lastError: unknown;
    for (const id of ids) {
      if (this.saunas.has(id)) {
        found += 1;
        continue;
      }
      try {
        const state = await this.client.getDeviceState(id);
        if (state.active === undefined) {
          this.log.info('Skipped a device in the MyHarvia account that is not a sauna controller.');
          continue;
        }
        const name = typeof state.displayName === 'string' ? state.displayName : undefined;
        const sauna = this.addSauna(id, name);
        sauna.applyState(state);
        await this.pollSauna(sauna);
        found += 1;
      } catch (error) {
        // One unreadable device must not take the others down.
        lastError = error;
        this.log.warn(`Skipped a device that could not be read: ${errorText(error)}`);
      }
    }
    if (found === 0) throw lastError ?? new Error('no Xenio sauna found in this MyHarvia account');
  }

  private addSauna(id: string, name?: string): Sauna {
    const { log, settings } = this;
    const label = homeKitName(name ?? this.cachedName(id) ?? 'Sauna');
    const sauna = new Sauna(id, this.client, {
      requireDoorClosed: settings.requireDoorClosed,
      requireRemoteStart: settings.requireRemoteStart,
      readyTemperature: settings.readyTemperature,
      staleAfterMs: Math.max(5 * 60_000, settings.pollSeconds * 3_000),
    }, {
      info: (message) => log.info(`[${label}] ${message}`),
      warn: (message) => log.warn(`[${label}] ${message}`),
      error: (message) => log.error(`[${label}] ${message}`),
      debug: (message) => log.debug(`[${label}] ${message}`),
    });
    sauna.setMaxListeners(50);
    this.saunas.set(id, sauna);

    const kinds: AccessoryKind[] = ['thermostat', ...(Object.keys(FEATURE_DEFAULTS) as FeatureKey[])];
    for (const kind of kinds) {
      const uuid = this.api.hap.uuid.generate(`${id}-${kind}`);
      const existing = this.cached.get(uuid);
      if (kind !== 'thermostat' && !settings.features[kind]) {
        if (existing) {
          this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [existing]);
          this.cached.delete(uuid);
        }
        continue;
      }
      const accessory = existing ?? new this.api.platformAccessory(`${label} ${ACCESSORY_LABELS[kind]}`, uuid);
      accessory.context = { deviceId: id, kind, saunaName: label };
      new SaunaAccessory(this.api, log, accessory, sauna, kind, settings.features.dehumidifier);
      if (!existing) {
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        this.cached.set(uuid, accessory);
        log.info(`Added "${accessory.displayName}".`);
      }
    }
    return sauna;
  }

  private cachedName(id: string): string | undefined {
    for (const { context } of this.cached.values()) {
      if (context.deviceId === id && typeof context.saunaName === 'string') return context.saunaName;
    }
    return undefined;
  }

  private startFeeds(): void {
    if (this.stopped) return;
    const debug = (message: string): void => this.log.debug(message);
    const onData = (data: JsonObject): void => this.handlePush(data);
    // The MyHarvia app listens on both addresses, and either can carry the updates.
    this.feeds = (['device', 'data'] as const).flatMap((endpoint) =>
      (['organizationId', 'email'] as const).map((receiver) =>
        new RealtimeFeed(this.client, endpoint, receiver, onData, debug)));
    this.feeds.forEach((feed) => feed.start());
  }

  private handlePush(data: JsonObject): void {
    if (isObject(data.onStateUpdated)) {
      const state = parseObject(data.onStateUpdated.reported);
      if (state && typeof state.deviceId === 'string') this.saunas.get(state.deviceId)?.applyState(state);
    }
    if (isObject(data.onDataUpdates) && isObject(data.onDataUpdates.item)) {
      const { item } = data.onDataUpdates;
      const telemetry = parseTelemetry(item);
      if (telemetry && typeof item.deviceId === 'string') this.saunas.get(item.deviceId)?.applyTelemetry(telemetry);
    }
  }
}

/** HomeKit names may hold only letters, digits, spaces and apostrophes. */
export function homeKitName(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{N}' ]/gu, ' ').replace(/ +/g, ' ').replace(/^[' ]+|[' ]+$/g, '');
  return cleaned.slice(0, 40).trim() || 'Sauna';
}
