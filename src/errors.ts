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

  constructor(code: ErrorCode, message: string, options: { hint?: string; retryable?: boolean; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
    this.hint = options.hint;
    this.retryable = options.retryable ?? false;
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

  constructor(message: string, options: { status?: number; path: string; cause?: unknown; write?: boolean }) {
    const status = options.status;
    const code = status === 401 ? ErrorCode.Auth : status === 403 ? ErrorCode.Forbidden : status === 404 ? ErrorCode.NotFound : ErrorCode.Upstream;
    const unanswered = status === undefined || status >= 500;
    // A write that timed out or got a server error may have been applied all the same, so repeating it blindly
    // could apply it twice. Only a read, or a write turned away for rate, is safe to send again as it is.
    const retryable = status === 429 || (unanswered && options.write !== true);
    const hint = code === ErrorCode.Auth ? AUTH_HINT : code === ErrorCode.Forbidden ? FORBIDDEN_HINT : unanswered && options.write ? MAYBE_APPLIED_HINT : undefined;
    super(code, message, { retryable, cause: options.cause, ...(hint ? { hint } : {}) });
    this.status = status;
    this.path = options.path;
  }
}

const MAYBE_APPLIED_HINT = 'The change may have been applied anyway. Read the current state before sending it again.';
// SmartUI answers 403 to a valid key that lacks a project permission, or when the org has the feature turned off.
const FORBIDDEN_HINT = 'The credentials work, but this user or organisation is not allowed to do this; the reason is in the message.';
const AUTH_HINT = 'Check LT_USERNAME and LT_ACCESS_KEY in the MCP server config; the access key is under Profile > Access key in TestMu AI.';
