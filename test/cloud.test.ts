import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, test } from 'node:test';
import { CognitoTokens } from '../src/api/auth.js';
import { HarviaClient } from '../src/api/client.js';
import { RealtimeFeed } from '../src/api/realtime.js';
import { FakeHarvia, sleep, until } from './fake-harvia.js';

let harvia: FakeHarvia;
let invalidated: string[];
let token: string;
let client: HarviaClient;

beforeEach(async () => {
  harvia = new FakeHarvia();
  await harvia.start();
  invalidated = [];
  token = 'token-1';
  client = new HarviaClient('', '', {
    discoveryUrl: harvia.url,
    allowAnyEndpoint: true,
    tokens: {
      getIdToken: async () => token,
      invalidate: (old) => {
        invalidated.push(old);
        token = 'token-2';
      },
    },
  });
});
afterEach(() => harvia.stop());

test('reads devices, state and telemetry', async () => {
  assert.deepEqual(await client.getDeviceIds(), ['xenio-1']);
  assert.equal((await client.getDeviceState('xenio-1')).targetTemp, 80);
  assert.equal((await client.getLatestData('xenio-1'))?.data.temperature, 21);
});

test('an error inside an HTTP 200 is a failure', async () => {
  harvia.intercept = () => ({ body: { data: { requestStateChange: null }, errors: [{ message: 'Device offline' }] } });
  await assert.rejects(client.requestStateChange('xenio-1', { active: 0 }), /Device offline/);
  harvia.intercept = () => ({ body: { data: { requestStateChange: false } } });
  await assert.rejects(client.requestStateChange('xenio-1', { active: 0 }), /did not accept/);
  harvia.intercept = () => ({ status: 502, body: 'x' });
  await assert.rejects(client.requestStateChange('xenio-1', { active: 0 }), /HTTP 502/);
  assert.equal(harvia.calls.length, 3); // commands are not repeated blindly
});

test('an error text cannot fake log lines', async () => {
  harvia.intercept = () => ({ body: { errors: [{ message: 'x\n[Harvia] fake\u001b[2J\u2028y' }] } });
  await assert.rejects(client.getDeviceIds(), { message: 'Harvia rejected the request: x [Harvia] fake [2J y' });
});

test('an endless answer is cut off', async () => {
  harvia.intercept = () => ({ body: 'x'.repeat(2 * 1024 * 1024) });
  await assert.rejects(client.getDeviceIds(), /too large/);
});

test('a refused token leads to one new login and one repeat', async () => {
  harvia.intercept = (call) => (call.token === 'token-1' ? { status: 401, body: {} } : undefined);
  await client.requestStateChange('xenio-1', { light: 1 });
  assert.deepEqual(invalidated, ['token-1']);
  assert.deepEqual(harvia.commands, [{ light: 1 }]);
  harvia.calls = [];
  harvia.intercept = () => ({ body: { errors: [{ errorType: 'UnauthorizedException' }] } });
  await assert.rejects(client.requestStateChange('xenio-1', { light: 1 }), /refused the login token/);
  assert.equal(harvia.calls.length, 2);
});

test('a command whose time is up is never sent', async () => {
  await assert.rejects(client.requestStateChange('xenio-1', { active: 1 }, AbortSignal.abort()));
  assert.deepEqual(harvia.commands, []);
});

test('the token only goes to AppSync addresses', async () => {
  const strict = new HarviaClient('', '', {
    discoveryUrl: harvia.url, tokens: { getIdToken: async () => 'secret', invalidate: () => undefined },
  });
  await assert.rejects(strict.getDeviceIds(), /unexpected address/);
  assert.equal(harvia.calls.length, 0);
});

test('a live feed delivers updates, survives junk, and reconnects without leaking', async () => {
  const received: unknown[] = [];
  const debug: string[] = [];
  const feed = new RealtimeFeed(client, 'device', 'organizationId', (data) => {
    if ('explode' in data) throw new Error('boom');
    received.push(data);
  }, (message) => debug.push(message), 120);
  feed.start();
  await until(() => harvia.sockets.length === 1, 'the subscription');
  const first = harvia.sockets[0]!;
  assert.equal(JSON.parse(first.start.payload.data).variables.receiver, 'org-1');

  first.socket.send('not json');
  first.socket.send('[]');
  first.socket.send('{"type":"data","payload":null}');
  harvia.push('device', { explode: true });
  harvia.push('device', { onStateUpdated: { reported: '{}' } });
  await until(() => received.length === 1, 'the update');

  await until(() => harvia.sockets.length === 2, 'the renewed feed');
  await until(() => first.socket.readyState === first.socket.CLOSED, 'the old socket to close');

  harvia.sockets[1]!.socket.terminate();
  await until(() => harvia.sockets.length === 3, 'the reconnect');
  feed.stop();
  await sleep(200);
  assert.equal(harvia.sockets.length, 3);
  assert.ok(!debug.some((line) => line.includes('token-1')), 'tokens stay out of the log');
});

test('a refused live subscription gets a new token', async () => {
  harvia.keepAliveMs = 10_000;
  const feed = new RealtimeFeed(client, 'data', 'email', () => undefined, () => undefined);
  feed.start();
  await until(() => harvia.sockets.length === 1, 'the subscription');
  harvia.sockets[0]!.socket.send('{"type":"error","payload":{"errors":[{"errorType":"UnauthorizedException"}]}}');
  await until(() => harvia.sockets.length === 2, 'the reconnect');
  feed.stop();
  assert.deepEqual(invalidated, ['token-1']);
  assert.equal(harvia.sockets[1]!.start.payload.extensions.authorization.Authorization, 'token-2');
});

test('a feed that is accepted and then ended is retried more and more slowly', async () => {
  harvia.keepAliveMs = 10_000;
  const debug: string[] = [];
  const feed = new RealtimeFeed(client, 'device', 'email', () => undefined, (message) => debug.push(message));
  feed.start();
  for (const count of [1, 2]) {
    await until(() => harvia.sockets.length === count, 'the subscription');
    harvia.sockets[count - 1]!.socket.send('{"type":"start_ack"}');
    harvia.sockets[count - 1]!.socket.send('{"type":"complete"}');
    await until(() => debug.length === count, 'the reconnect to be planned');
  }
  feed.stop();
  assert.match(debug[1]!, /reconnecting in [23] s/);
});

test('the login only goes to an Amazon address', async () => {
  const discovery = createServer((_request, response) => void response.end(
    JSON.stringify({ endpoint: 'x', userPoolId: 'evil.example/_x', clientId: 'c' }),
  ));
  await new Promise<void>((resolve) => discovery.listen(0, '127.0.0.1', resolve));
  try {
    const strict = new HarviaClient('user@example.com', 'secret', {
      discoveryUrl: `http://127.0.0.1:${(discovery.address() as AddressInfo).port}`, allowAnyEndpoint: true,
    });
    await assert.rejects(strict.getDeviceIds(), /no login configuration/);
  } finally {
    discovery.closeAllConnections();
    discovery.close();
  }
});

test('logs in with SRP, shares one login, and pauses after a refusal', async () => {
  const cognito = await fakeCognito('user@example.com', 'right');
  try {
    const pool = async () => ({ userPoolId: 'eu-west-1_Pool', clientId: 'app', endpoint: cognito.url });
    const good = new CognitoTokens('user@example.com', 'right', pool);
    const [a, b] = await Promise.all([good.getIdToken(), good.getIdToken()]);
    assert.equal(a, b);
    assert.equal(cognito.logins(), 1);
    assert.equal(await good.getIdToken(), a);
    good.invalidate('some older token');
    await good.getIdToken();
    assert.equal(cognito.logins(), 1);
    good.invalidate(a);
    await good.getIdToken();
    assert.equal(cognito.logins(), 2);

    good.invalidate(await good.getIdToken());
    await good.getIdToken();
    assert.equal(cognito.logins(), 2, 'a token that keeps being refused does not cause a login each time');

    const bad = new CognitoTokens('user@example.com', 'wrong', pool);
    await assert.rejects(bad.getIdToken(), /refused the login/);
    await assert.rejects(bad.getIdToken(), /refused the login/);
    assert.equal(cognito.logins(), 3);
    assert.ok(!cognito.bodies().includes('right'), 'the password is not sent');
  } finally {
    cognito.close();
  }
});

/** The server half of Cognito's SRP login, written from the protocol rather than from the client library. */
async function fakeCognito(user: string, password: string) {
  const N = BigInt('0x' + [
    'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DD',
    'EF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED',
    'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F',
    '83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B',
    'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA0510',
    '15728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7',
    'ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200C',
    'BBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF',
  ].join(''));
  const g = 2n;
  const pad = (value: bigint): Buffer => {
    let hex = value.toString(16);
    if (hex.length % 2) hex = `0${hex}`;
    return Buffer.from(/^[89a-f]/i.test(hex) ? `00${hex}` : hex, 'hex');
  };
  const hash = (...parts: (Buffer | string)[]): Buffer => {
    const h = createHash('sha256');
    parts.forEach((part) => h.update(part));
    return h.digest();
  };
  const hmac = (key: Buffer, ...parts: (Buffer | string)[]): Buffer => {
    const h = createHmac('sha256', key);
    parts.forEach((part) => h.update(part));
    return h.digest();
  };
  const int = (buffer: Buffer): bigint => BigInt(`0x${buffer.toString('hex')}`);
  const pow = (base: bigint, exponent: bigint): bigint => {
    let result = 1n;
    for (base %= N; exponent > 0n; exponent >>= 1n, base = (base * base) % N) if (exponent & 1n) result = (result * base) % N;
    return result;
  };

  const salt = randomBytes(16).toString('hex');
  // As in Amazon's own clients, the salt is a number: a zero byte in front of it does not count.
  const v = pow(g, int(hash(pad(BigInt(`0x${salt}`)), hash(`Pool${user}:${password}`))));
  const b = int(randomBytes(128));
  const B = (int(hash(pad(N), pad(g))) * v + pow(g, b)) % N;
  const secretBlock = randomBytes(32);
  const jwt = (claims: object): string =>
    [{ alg: 'none' }, claims].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.') + '.sig';

  let A = 0n;
  let logins = 0;
  let bodies = '';
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      bodies += raw;
      const body = JSON.parse(raw);
      const send = (status: number, answer: object): void => void response
        .writeHead(status, { 'content-type': 'application/x-amz-json-1.1' }).end(JSON.stringify(answer));
      if (body.AuthFlow === 'USER_SRP_AUTH') {
        logins += 1;
        A = BigInt(`0x${body.AuthParameters.SRP_A}`);
        return send(200, { ChallengeName: 'PASSWORD_VERIFIER', ChallengeParameters: {
          SALT: salt, SRP_B: B.toString(16), SECRET_BLOCK: secretBlock.toString('base64'),
          USER_ID_FOR_SRP: user, USERNAME: user,
        } });
      }
      const answers = body.ChallengeResponses ?? {};
      const u = int(hash(pad(A), pad(B)));
      const S = pow(A * pow(v, u), b);
      const key = hmac(hmac(pad(u), pad(S)), 'Caldera Derived Key', Buffer.from([1])).subarray(0, 16);
      const expected = hmac(key, 'Pool', user, secretBlock, String(answers.TIMESTAMP)).toString('base64');
      if (answers.PASSWORD_CLAIM_SIGNATURE !== expected) {
        return send(400, { __type: 'NotAuthorizedException', message: 'Incorrect username or password.' });
      }
      const now = Math.floor(Date.now() / 1000);
      const claims = { sub: 'u', iat: now, exp: now + 3600, login: logins };
      send(200, { AuthenticationResult: {
        IdToken: jwt({ ...claims, token_use: 'id', aud: 'app' }),
        AccessToken: jwt({ ...claims, token_use: 'access', client_id: 'app', username: user }),
        RefreshToken: 'refresh', ExpiresIn: 3600, TokenType: 'Bearer',
      } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    logins: () => logins,
    bodies: () => bodies,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
