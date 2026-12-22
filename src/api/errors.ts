/** The Harvia cloud refused the stored email or password. */
export class CredentialsError extends Error {}

/** The access token was refused; logging in again may help. */
export class TokenRejectedError extends Error {}

/** Harvia answered, and the answer was an error. */
export class ApiError extends Error {}

/** Harvia could not be reached, or did not answer in time. */
export class ConnectionError extends Error {}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
