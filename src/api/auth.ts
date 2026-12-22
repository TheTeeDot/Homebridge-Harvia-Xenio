import { CognitoAuth, type StorageAdapter } from 'amazon-cognito-identity-js';
import { ConnectionError, CredentialsError, errorText } from './errors.js';

const LOGIN_TIMEOUT_MS = 30_000;
/** Do not hammer the login with a wrong password: that can lock the account. */
const REFUSED_LOGIN_PAUSE_MS = 15 * 60_000;

/** After one new login for a refused token, a next refusal is not solved by logging in yet again. */
const RELOGIN_PAUSE_MS = 5 * 60_000;

const CREDENTIAL_ERRORS = new Set([
  'NotAuthorizedException',
  'UserNotFoundException',
  'UserNotConfirmedException',
  'PasswordResetRequiredException',
]);

export interface UserPool {
  userPoolId: string;
  clientId: string;
  /** Only set by tests. */
  endpoint?: string;
}

export interface TokenSource {
  getIdToken(): Promise<string>;
  /** Forget a token that the cloud refused, unless it was already replaced. */
  invalidate(token: string): void;
}

function memoryStorage(): StorageAdapter {
  const items = new Map<string, string>();
  return {
    getItem: async (key) => items.get(key) ?? null,
    setItem: async (key, value) => void items.set(key, value),
    removeItem: async (key) => void items.delete(key),
  };
}

/** Logs in to the MyHarvia user pool and keeps the ID token fresh. */
export class CognitoTokens implements TokenSource {
  private session: CognitoAuth | undefined;
  private pending: Promise<string> | undefined;
  private lastToken: string | undefined;
  private invalidatedAt = -Infinity;
  private refused: { until: number; error: CredentialsError } | undefined;

  constructor(
    private readonly username: string,
    private readonly password: string,
    private readonly getUserPool: () => Promise<UserPool>,
  ) {}

  getIdToken(): Promise<string> {
    // Several feeds and the poll ask at once; they share one login.
    this.pending ??= withTimeout(this.obtain(), LOGIN_TIMEOUT_MS)
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }

  invalidate(token: string): void {
    if (token !== this.lastToken || Date.now() - this.invalidatedAt < RELOGIN_PAUSE_MS) return;
    this.invalidatedAt = Date.now();
    this.session = undefined;
  }

  private async obtain(): Promise<string> {
    if (this.refused && Date.now() < this.refused.until) throw this.refused.error;
    if (this.session) {
      try {
        return await this.readToken(this.session);
      } catch {
        this.session = undefined; // refresh failed: log in again below
      }
    }
    const pool = await this.getUserPool();
    // Tokens stay in memory; nothing is written to disk.
    const session = new CognitoAuth({ ...pool, tokenStorage: memoryStorage(), tokenRefreshThreshold: 120 });
    try {
      const result = await session.signIn({ username: this.username, password: this.password });
      if (!result.isSignedIn) {
        throw new CredentialsError(
          `MyHarvia asks for an extra login step (${result.nextStep.signInStep}). Complete it in the MyHarvia app.`,
        );
      }
      const token = await this.readToken(session);
      this.session = session;
      this.refused = undefined;
      return token;
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (error instanceof CredentialsError || CREDENTIAL_ERRORS.has(name)) {
        const refusal = error instanceof CredentialsError
          ? error
          : new CredentialsError(`MyHarvia refused the login (${name}). Check the email and password.`);
        this.refused = { until: Date.now() + REFUSED_LOGIN_PAUSE_MS, error: refusal };
        throw refusal;
      }
      throw new ConnectionError(`MyHarvia login failed: ${name || errorText(error)}`);
    }
  }

  private async readToken(session: CognitoAuth): Promise<string> {
    const { tokens } = await session.fetchAuthSession();
    const token = tokens?.idToken?.toString();
    if (!token) throw new ConnectionError('MyHarvia login returned no ID token');
    this.lastToken = token;
    return token;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ConnectionError('MyHarvia login timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
