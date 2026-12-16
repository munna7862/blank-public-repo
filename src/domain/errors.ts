export class AppError extends Error {
  /**
   * Set when the refused request still wrote something that must be kept (for example a late
   * worker's update stored as stale evidence). `idempotent()` then commits those writes and stores
   * the error as the receipt, so a retry gets the same answer and nothing is written twice.
   */
  commit = false;

  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, code = 'bad_request') => new AppError(400, code, msg);
export const unauthorized = (msg = 'Sign in first.') => new AppError(401, 'unauthorized', msg);
export const forbidden = (msg = 'You do not have access to this.', code = 'forbidden') =>
  new AppError(403, code, msg);
export const notFound = (msg = 'Not found.') => new AppError(404, 'not_found', msg);
export const conflict = (msg: string, code = 'conflict') => new AppError(409, code, msg);
export const tooMany = (msg: string, retryAfterSeconds: number) =>
  Object.assign(new AppError(429, 'rate_limited', msg), { retryAfterSeconds });
