export const ErrorCode = {
  Config: 'config',
  Auth: 'auth',
  Forbidden: 'forbidden',
  NotFound: 'not_found',
  InvalidInput: 'invalid_input',
  Upstream: 'upstream',
  NotConfirmed: 'not_confirmed',
  Cancelled: 'cancelled',
  WritesOff: 'writes_off',
  Internal: 'internal',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly hint: string | undefined;
  readonly retryable: boolean;
  // Set when the message repeats text the server sent (names, a refusal reason), so the result carries the
  // data-not-instructions notice. ApiError always quotes the server, so it need not set this.
  readonly quotesServer: boolean;

  constructor(code: ErrorCode, message: string, options: { hint?: string; retryable?: boolean; cause?: unknown; quotesServer?: boolean } = {}) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
    this.hint = options.hint;
    this.retryable = options.retryable ?? false;
    this.quotesServer = options.quotesServer ?? false;
  }
}

export class ConfigError extends AppError {
  constructor(message: string, hint?: string) {
    super(ErrorCode.Config, message, hint === undefined ? {} : { hint });
  }
}

export class InvalidInputError extends AppError {
  constructor(message: string, hint?: string) {
    super(ErrorCode.InvalidInput, message, hint === undefined ? {} : { hint });
  }
}

export class NotFoundError extends AppError {
  constructor(message: string, hint?: string) {
    super(ErrorCode.NotFound, message, hint === undefined ? {} : { hint });
  }
}

export class ApiError extends AppError {
  readonly status: number | undefined;
  readonly path: string;

  constructor(message: string, options: { status?: number; path: string; cause?: unknown; write?: boolean; answered?: boolean }) {
    const status = options.status;
    const code = status === 401 ? ErrorCode.Auth : status === 403 ? ErrorCode.Forbidden : status === 404 ? ErrorCode.NotFound : ErrorCode.Upstream;
    // answered means a response body came back but did not match the schema. That is not a transport failure, so it
    // is never retryable: the shape will not change on a resend, and for a write the change has likely applied.
    const unanswered = !options.answered && (status === undefined || status >= 500);
    // A write that timed out or got a server error may have been applied all the same, so repeating it blindly
    // could apply it twice. Only a read, or a write turned away for rate, is safe to send again as it is.
    const retryable = status === 429 || (unanswered && options.write !== true);
    // For a write, warn it may have landed whenever we cannot confirm the result: a timeout/5xx, or a response we
    // could not parse.
    const mayHaveApplied = options.write === true && (unanswered || options.answered === true);
    const hint = code === ErrorCode.Auth ? AUTH_HINT : code === ErrorCode.Forbidden ? FORBIDDEN_HINT : mayHaveApplied ? MAYBE_APPLIED_HINT : undefined;
    super(code, message, { retryable, cause: options.cause, ...(hint ? { hint } : {}) });
    this.status = status;
    this.path = options.path;
  }
}

const MAYBE_APPLIED_HINT = 'The change may have been applied anyway. Read the current state before sending it again.';
// SmartUI answers 403 to a valid key that lacks a project permission, or when the org has the feature turned off.
const FORBIDDEN_HINT = 'The credentials work, but this user or organisation is not allowed to do this; the reason is in the message.';
const AUTH_HINT = 'SmartUI refused the credentials. Call smartui_check_setup: it says whether they came from LT_USERNAME and LT_ACCESS_KEY or from `smartui login`, and how to fix that one.';
