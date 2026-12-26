import { isObject, parseObject, type JsonObject } from '../status.js';
import { CognitoTokens, type TokenSource, type UserPool } from './auth.js';
import { ApiError, ConnectionError, errorText, TokenRejectedError } from './errors.js';

const DISCOVERY_URL = 'https://prod.myharvia-cloud.net';
const REQUEST_TIMEOUT_MS = 20_000;
/** Real answers are a few kilobytes. */
const MAX_ANSWER_BYTES = 1024 * 1024;
const APPSYNC_URL = /^https:\/\/([\w-]+)\.appsync-api\.([\w-]+)\.amazonaws\.com\/graphql$/;
/** The region in it becomes part of the login address. */
const USER_POOL_ID = /^[a-z0-9-]+_[A-Za-z0-9]+$/;

export type Endpoint = 'users' | 'device' | 'data';

export interface Telemetry {
  timestamp: number | undefined;
  data: JsonObject;
}

export interface RealtimeTarget {
  url: string;
  host: string;
  token: string;
}

/** What the rest of the plugin needs from the cloud. */
export interface SaunaCloud {
  getDeviceState(deviceId: string, signal?: AbortSignal): Promise<JsonObject>;
  requestStateChange(deviceId: string, payload: JsonObject, signal?: AbortSignal): Promise<void>;
}

export interface ClientOptions {
  /** Test hooks. Production code never sets these. */
  discoveryUrl?: string;
  tokens?: TokenSource;
  allowAnyEndpoint?: boolean;
}

export class HarviaClient implements SaunaCloud {
  private readonly tokens: TokenSource;
  private readonly discoveryUrl: string;
  private readonly discovered = new Map<string, JsonObject>();
  private receivers: { organizationId: string; email: string } | undefined;

  constructor(username: string, password: string, private readonly options: ClientOptions = {}) {
    this.discoveryUrl = options.discoveryUrl ?? DISCOVERY_URL;
    this.tokens = options.tokens ?? new CognitoTokens(username, password, () => this.userPool());
  }

  async getDeviceIds(): Promise<string[]> {
    const data = await this.graphql('device', 'query Query {\n  getDeviceTree\n}\n', {});
    let tree: unknown = data.getDeviceTree;
    if (typeof tree === 'string') {
      try {
        tree = JSON.parse(tree);
      } catch {
        throw new ApiError('Harvia sent an unreadable device list');
      }
    }
    const root: unknown = Array.isArray(tree) ? tree[0] : undefined;
    const children = isObject(root) && Array.isArray(root.c) ? root.c : [];
    return children
      .map((node: unknown) => (isObject(node) && isObject(node.i) ? node.i.name : undefined))
      .filter((id: unknown): id is string => typeof id === 'string' && id !== '');
  }

  async getDeviceState(deviceId: string, signal?: AbortSignal): Promise<JsonObject> {
    const data = await this.graphql(
      'device',
      'query Query($deviceId: ID!) {\n  getDeviceState(deviceId: $deviceId) {\n    reported\n    timestamp\n  }\n}\n',
      { deviceId },
      signal,
    );
    const reported = isObject(data.getDeviceState) ? parseObject(data.getDeviceState.reported) : undefined;
    if (!reported) throw new ApiError('Harvia returned no state for this device');
    return reported;
  }

  async getLatestData(deviceId: string): Promise<Telemetry | undefined> {
    // `String!` here but `ID!` on the device endpoint: the two schemas differ.
    const data = await this.graphql(
      'data',
      'query Query($deviceId: String!) {\n  getLatestData(deviceId: $deviceId) {\n    timestamp\n    data\n  }\n}\n',
      { deviceId },
    );
    return isObject(data.getLatestData) ? parseTelemetry(data.getLatestData) : undefined;
  }

  async requestStateChange(deviceId: string, payload: JsonObject, signal?: AbortSignal): Promise<void> {
    const data = await this.graphql(
      'device',
      'mutation Mutation($deviceId: ID!, $state: AWSJSON!, $getFullState: Boolean) {\n'
        + '  requestStateChange(deviceId: $deviceId, state: $state, getFullState: $getFullState)\n}\n',
      { deviceId, state: JSON.stringify(payload), getFullState: false },
      signal,
    );
    if (data.requestStateChange === false) throw new ApiError('Harvia did not accept the command');
  }

  /** The two addresses that push updates are sent to. */
  async getReceivers(): Promise<{ organizationId: string; email: string }> {
    if (this.receivers) return this.receivers;
    const data = await this.graphql(
      'users',
      'query Query {\n  getCurrentUserDetails {\n    email\n    organizationId\n  }\n}\n',
      {},
    );
    const user = data.getCurrentUserDetails;
    if (!isObject(user) || typeof user.email !== 'string' || typeof user.organizationId !== 'string') {
      throw new ApiError('Harvia returned no user details');
    }
    this.receivers = { email: user.email, organizationId: user.organizationId };
    return this.receivers;
  }

  /** The URL holds the login token, so it must never be logged. */
  async getRealtimeTarget(endpoint: 'device' | 'data'): Promise<RealtimeTarget> {
    const url = new URL(await this.endpointUrl(endpoint));
    const token = await this.tokens.getIdToken();
    const host = url.host;
    const header = Buffer.from(JSON.stringify({ Authorization: token, host })).toString('base64');
    url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
    url.host = host.replace('.appsync-api.', '.appsync-realtime-api.');
    url.search = `?header=${encodeURIComponent(header)}&payload=e30=`;
    return { url: url.toString(), host, token };
  }

  invalidateToken(token: string): void {
    this.tokens.invalidate(token);
  }

  private async graphql(
    endpoint: Endpoint, query: string, variables: JsonObject, signal?: AbortSignal,
  ): Promise<JsonObject> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await this.graphqlOnce(endpoint, query, variables, combined);
    } catch (error) {
      // A refused token was not acted on, so one repeat is safe for commands too.
      if (!(error instanceof TokenRejectedError)) throw error;
      return this.graphqlOnce(endpoint, query, variables, combined);
    }
  }

  private async graphqlOnce(
    endpoint: Endpoint, query: string, variables: JsonObject, signal: AbortSignal,
  ): Promise<JsonObject> {
    const url = await this.endpointUrl(endpoint);
    const token = await this.tokens.getIdToken();
    signal.throwIfAborted(); // never send a command whose time has already run out
    const operationName = query.startsWith('mutation') ? 'Mutation' : 'Query';
    const { status, body } = await fetchJson(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: token },
      body: JSON.stringify({ operationName, query, variables }),
      signal,
    });
    const errors = isObject(body) && Array.isArray(body.errors) ? body.errors.filter(isObject) : [];
    if (status === 401 || status === 403 || errors.some((e) => /^Unauthorized/.test(String(e.errorType)))) {
      this.tokens.invalidate(token);
      throw new TokenRejectedError('Harvia refused the login token');
    }
    // AppSync reports failures inside an HTTP 200, so the body decides.
    if (errors.length > 0) {
      const text = errors.map((e) => String(e.message ?? e.errorType ?? 'unknown error')).join('; ');
      // This goes to the log, so it must not be able to fake log lines or control a terminal.
      throw new ApiError(`Harvia rejected the request: ${text.slice(0, 200).replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')}`);
    }
    if (status !== 200 || !isObject(body) || !isObject(body.data)) {
      throw new ApiError(`Harvia sent an unexpected answer (HTTP ${status})`);
    }
    return body.data;
  }

  private async endpointUrl(endpoint: Endpoint): Promise<string> {
    const url = (await this.discover(endpoint)).endpoint;
    // The login token is sent here, so only accept an AppSync address.
    if (typeof url !== 'string' || !(this.options.allowAnyEndpoint || APPSYNC_URL.test(url))) {
      throw new ApiError(`Harvia sent an unexpected address for "${endpoint}"`);
    }
    return url;
  }

  private async userPool(): Promise<UserPool> {
    const { userPoolId, clientId } = await this.discover('users');
    if (typeof userPoolId !== 'string' || !USER_POOL_ID.test(userPoolId) || typeof clientId !== 'string') {
      throw new ApiError('Harvia sent no login configuration');
    }
    return { userPoolId, clientId };
  }

  private async discover(name: Endpoint): Promise<JsonObject> {
    const known = this.discovered.get(name);
    if (known) return known;
    const { status, body } = await fetchJson(`${this.discoveryUrl}/${name}/endpoint`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (status !== 200 || !isObject(body)) {
      throw new ApiError(`Harvia sent no address for "${name}" (HTTP ${status})`);
    }
    this.discovered.set(name, body);
    return body;
  }
}

export function parseTelemetry(item: JsonObject): Telemetry | undefined {
  const data = parseObject(item.data);
  if (!data) return undefined;
  const timestamp = Number(item.timestamp);
  return { data, timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : undefined };
}

async function fetchJson(url: string, init: RequestInit): Promise<{ status: number; body: unknown }> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, { ...init, redirect: 'error' });
    text = await readText(response);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (init.signal?.aborted) throw new ConnectionError('Harvia did not answer in time');
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    throw new ConnectionError(`Could not reach Harvia: ${errorText(cause)}`);
  }
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: undefined };
  }
}


async function readText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) throw new ApiError('Harvia sent an answer that is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
