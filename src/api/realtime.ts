import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { isObject, parseObject, type JsonObject } from '../status.js';
import type { HarviaClient } from './client.js';
import { CredentialsError, errorText } from './errors.js';

/**
 * ha-harvia-sauna measured that a Xenio feed goes quiet after 12-14 minutes
 * while keep-alives go on, so every feed is renewed well before that.
 */
const RENEW_AFTER_MS = 5 * 60_000;
const DEFAULT_KEEPALIVE_TIMEOUT_MS = 5 * 60_000;
const HANDSHAKE_TIMEOUT_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;
/** Real updates are a few kilobytes; the library would accept 100 MB. */
const MAX_MESSAGE_BYTES = 1024 * 1024;
const REFUSED_LOGIN_BACKOFF_MS = 15 * 60_000;

const SUBSCRIPTIONS = {
  device: 'subscription Subscription($receiver: String!) {\n  onStateUpdated(receiver: $receiver) {\n'
    + '    desired\n    reported\n    timestamp\n    receiver\n  }\n}\n',
  data: 'subscription Subscription($receiver: String!) {\n  onDataUpdates(receiver: $receiver) {\n'
    + '    item {\n      deviceId\n      timestamp\n      sessionId\n      type\n      data\n    }\n  }\n}\n',
};

type Client = Pick<HarviaClient, 'getRealtimeTarget' | 'getReceivers' | 'invalidateToken'>;

/** One AppSync subscription that reconnects by itself and never throws. */
export class RealtimeFeed {
  private socket: WebSocket | undefined;
  private timer: NodeJS.Timeout | undefined;
  private attempts = 0;
  private stopped = false;

  constructor(
    private readonly client: Client,
    private readonly endpoint: 'device' | 'data',
    private readonly receiver: 'organizationId' | 'email',
    private readonly onData: (data: JsonObject) => void,
    private readonly debug: (message: string) => void,
    private readonly renewAfterMs = RENEW_AFTER_MS,
  ) {}

  start(): void {
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.dropSocket();
  }

  private async connect(): Promise<void> {
    try {
      const receiver = (await this.client.getReceivers())[this.receiver];
      const { url, host, token } = await this.client.getRealtimeTarget(this.endpoint);
      if (!this.stopped) this.open(url, host, token, receiver);
    } catch (error) {
      this.reconnect(errorText(error), error instanceof CredentialsError ? REFUSED_LOGIN_BACKOFF_MS : 0);
    }
  }

  private open(url: string, host: string, token: string, receiver: string): void {
    const socket = new WebSocket(url, 'graphql-ws', {
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS, maxPayload: MAX_MESSAGE_BYTES,
    });
    this.socket = socket;
    const id = randomUUID();
    const openedAt = Date.now();
    let keepAliveMs = DEFAULT_KEEPALIVE_TIMEOUT_MS;

    // Only the current socket may act, so an old one can never cause a second connection.
    const fail = (reason: string): void => {
      if (this.socket === socket) this.reconnect(reason);
    };
    const watch = (): void => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => fail('no keep-alive'), keepAliveMs);
    };

    socket.on('open', () => {
      socket.send(JSON.stringify({ type: 'connection_init' }));
      watch();
    });
    socket.on('close', () => fail('closed'));
    socket.on('error', (error) => {
      if (this.socket !== socket) return;
      if (/\b40[13]\b/.test(error.message)) this.client.invalidateToken(token);
      fail(error.message);
    });
    socket.on('message', (raw) => {
      if (this.socket !== socket) return;
      const message = parseObject(raw.toString());
      if (!message) return;
      watch();
      switch (message.type) {
        case 'connection_ack': {
          const timeout = isObject(message.payload) ? Number(message.payload.connectionTimeoutMs) : NaN;
          if (timeout >= 1000 && timeout <= 60 * 60_000) keepAliveMs = timeout;
          watch();
          socket.send(JSON.stringify({
            id,
            type: 'start',
            payload: {
              data: JSON.stringify({ query: SUBSCRIPTIONS[this.endpoint], variables: { receiver } }),
              extensions: { authorization: { Authorization: token, host } },
            },
          }));
          break;
        }
        case 'data':
          this.attempts = 0;
          this.deliver(message);
          break;
        case 'ka':
          // Not on "start_ack": a server that accepts and then hangs up must not be called every second.
          this.attempts = 0;
          if (Date.now() - openedAt >= this.renewAfterMs) {
            socket.send(JSON.stringify({ id, type: 'stop' }));
            this.dropSocket();
            void this.connect();
          }
          break;
        case 'complete':
          fail('subscription ended');
          break;
        case 'error':
        case 'connection_error':
          if (/Unauthorized|40[13]/.test(JSON.stringify(message.payload ?? ''))) this.client.invalidateToken(token);
          fail('subscription refused');
          break;
      }
    });
  }

  private deliver(message: JsonObject): void {
    if (!isObject(message.payload) || !isObject(message.payload.data)) return;
    try {
      this.onData(message.payload.data);
    } catch (error) {
      this.debug(`Ignored an update that could not be read: ${errorText(error)}`);
    }
  }

  private reconnect(reason: string, minimumDelay = 0): void {
    this.dropSocket();
    if (this.stopped) return;
    const backoff = Math.min(1000 * 2 ** this.attempts, MAX_BACKOFF_MS) + Math.random() * 1000;
    this.attempts = Math.min(this.attempts + 1, 10);
    const delay = Math.max(backoff, minimumDelay);
    this.debug(`Live ${this.endpoint} feed: ${reason}; reconnecting in ${Math.round(delay / 1000)} s`);
    this.timer = setTimeout(() => void this.connect(), delay);
  }

  private dropSocket(): void {
    clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = undefined;
    if (!socket) return;
    socket.removeAllListeners();
    socket.on('error', () => undefined); // terminate() during the handshake emits one
    socket.terminate();
  }
}
