export class ServiceError extends Error {
  constructor(
    message: string,
    public code?: string,
    public details?: unknown,
    public status?: number,
  ) {
    super(message);
    this.name = 'ServiceError';
  }

  static fromResponse(error: unknown): ServiceError {
    if (error instanceof ServiceError) {
      return error;
    }

    if (error instanceof Error) {
      return new ServiceError(error.message, 'UNKNOWN_ERROR', error);
    }

    return new ServiceError('An unknown error occurred', 'UNKNOWN_ERROR', error);
  }
}

export class AuthenticationError extends ServiceError {
  constructor(message = 'Authentication failed') {
    super(message, 'AUTH_ERROR', undefined, 401);
    this.name = 'AuthenticationError';
  }
}

export class ValidationError extends ServiceError {
  constructor(message: string, details?: unknown) {
    super(message, 'VALIDATION_ERROR', details, 400);
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends ServiceError {
  constructor(message: string) {
    super(message, 'NOT_FOUND', undefined, 404);
    this.name = 'NotFoundError';
  }
}

export const HEADER_TIMEOUT = 'HEADER_TIMEOUT';

export class NetworkError extends ServiceError {
  constructor(message = 'Network request failed', code = 'NETWORK_ERROR') {
    super(message, code);
    this.name = 'NetworkError';
  }
}

export const isHeaderTimeout = (error: unknown): boolean =>
  error instanceof ServiceError && error.code === HEADER_TIMEOUT;

export const isNotFoundError = (error: unknown): boolean =>
  (error as { status?: number } | null)?.status === 404;

// A deleted chat answers 404, and its messages 403
export const isChatRefused = (error: unknown): boolean =>
  error instanceof ServiceError && (error.status === 403 || error.status === 404);

export const isMessageIdInUse = (error: unknown): boolean =>
  error instanceof ServiceError && error.code === 'MESSAGE_ID_IN_USE';

export function isTransientStatus(status: number): boolean {
  return status === 500 || status === 503 || status === 504;
}
