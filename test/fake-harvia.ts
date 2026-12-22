import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

export interface GraphQLCall {
  endpoint: string;
  token: string | undefined;
  query: string;
  variables: Record<string, unknown>;
}

/** A stand-in for the MyHarvia cloud, built from what both Home Assistant projects document. */
export class FakeHarvia {
  state: Record<string, unknown> = {
    deviceId: 'xenio-1', displayName: 'Sauna', active: 0, light: 0, fan: 0, steamEn: 0,
    targetTemp: 80, targetRh: 0, onTime: 360, statusCodes: 12,
  };
  telemetry: Record<string, unknown> = { temperature: 21, humidity: 30, heatOn: false, remainingTime: 0 };
  telemetryAt = Date.now();
  calls: GraphQLCall[] = [];
  commands: Record<string, unknown>[] = [];
  /** Return a body to replace the normal answer. */
  intercept: ((call: GraphQLCall) => { status?: number; body: unknown } | undefined) | undefined;
  /** Whether accepted commands change the reported state. */
  obeys = true;
  sockets: { socket: WebSocket; start: any; path: string }[] = [];
  keepAliveMs = 50;

  private server!: Server;
  private wss!: WebSocketServer;
  url = '';

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      let raw = '';
      request.on('data', (chunk) => (raw += chunk));
      request.on('end', () => {
        const [, endpoint = '', action] = (request.url ?? '').split('/');
        const send = (status: number, body: unknown): void => {
          response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
        };
        if (action === 'endpoint') {
          return send(200, { endpoint: `${this.url}/${endpoint}/graphql`, userPoolId: 'eu-west-1_x', clientId: 'c' });
        }
        const { query, variables } = JSON.parse(raw);
        const call = { endpoint, token: request.headers.authorization, query, variables };
        this.calls.push(call);
        const special = this.intercept?.(call);
        if (special) return send(special.status ?? 200, special.body);
        send(200, this.answer(call));
      });
    });
    this.wss = new WebSocketServer({ server: this.server, handleProtocols: () => 'graphql-ws' });
    this.wss.on('connection', (socket, request) => {
      const keepAlive = setInterval(() => socket.send('{"type":"ka"}'), this.keepAliveMs);
      socket.on('close', () => clearInterval(keepAlive));
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.type === 'connection_init') {
          socket.send(JSON.stringify({ type: 'connection_ack', payload: { connectionTimeoutMs: 300_000 } }));
        } else if (message.type === 'start') {
          this.sockets.push({ socket, start: message, path: request.url ?? '' });
          socket.send(JSON.stringify({ type: 'start_ack', id: message.id }));
        }
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.wss.clients.forEach((socket) => socket.terminate());
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  pushState(change: Record<string, unknown>): void {
    Object.assign(this.state, change);
    this.push('device', { onStateUpdated: { reported: JSON.stringify(this.state) } });
  }

  pushTelemetry(change: Record<string, unknown>): void {
    Object.assign(this.telemetry, change);
    this.telemetryAt = Math.max(Date.now(), this.telemetryAt + 1);
    this.push('data', { onDataUpdates: { item: {
      deviceId: 'xenio-1', timestamp: String(this.telemetryAt), data: JSON.stringify(this.telemetry),
    } } });
  }

  push(endpoint: string, data: unknown): void {
    for (const { socket, path, start } of this.sockets) {
      if (path.startsWith(`/${endpoint}/`)) socket.send(JSON.stringify({ type: 'data', id: start.id, payload: { data } }));
    }
  }

  private answer({ endpoint, query, variables }: GraphQLCall): unknown {
    if (query.includes('getCurrentUserDetails')) {
      return { data: { getCurrentUserDetails: { email: 'user@example.com', organizationId: 'org-1' } } };
    }
    if (query.includes('getDeviceTree')) {
      return { data: { getDeviceTree: JSON.stringify([{ i: { name: 'root' }, c: [{ i: { name: 'xenio-1' } }] }]) } };
    }
    if (query.includes('getDeviceState')) {
      return { data: { getDeviceState: { reported: JSON.stringify(this.state), timestamp: 1 } } };
    }
    if (query.includes('getLatestData')) {
      // The data schema wants String!; the real server refuses a variable of another type.
      if (endpoint !== 'data' || !query.includes('$deviceId: String!')) {
        return { data: null, errors: [{ errorType: 'ValidationError', message: 'Variable type mismatch' }] };
      }
      return { data: { getLatestData: { timestamp: String(this.telemetryAt), data: JSON.stringify(this.telemetry) } } };
    }
    if (query.includes('requestStateChange')) {
      const command = JSON.parse(String(variables.state));
      this.commands.push(command);
      if (this.obeys) Object.assign(this.state, command);
      return { data: { requestStateChange: true } };
    }
    return { errors: [{ message: 'unknown query' }] };
  }
}

export async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
