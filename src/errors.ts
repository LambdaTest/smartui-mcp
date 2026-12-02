export const ErrorCode = {
  Config: 'config',
  Auth: 'auth',
  NotFound: 'not_found',
  InvalidInput: 'invalid_input',
  Upstream: 'upstream',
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

  constructor(message: string, options: { status?: number; path: string; cause?: unknown }) {
    const status = options.status;
    const code = status === 401 || status === 403 ? ErrorCode.Auth : status === 404 ? ErrorCode.NotFound : ErrorCode.Upstream;
    const retryable = status === undefined || status === 429 || status >= 500;
    super(code, message, { retryable, cause: options.cause, ...(code === ErrorCode.Auth ? { hint: AUTH_HINT } : {}) });
    this.status = status;
    this.path = options.path;
  }
}

const AUTH_HINT = 'Check LT_USERNAME and LT_ACCESS_KEY in the MCP server config; the access key is under Profile > Access key in TestMu AI.';
