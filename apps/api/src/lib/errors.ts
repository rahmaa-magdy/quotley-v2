/**
Custom Error Class to have the error with code, message, status and details
 */

export interface ErrorEnvelope {
  code: string;
  message: string;
  request_id: string;
  details?: Record<string, unknown>;
}

export class AppError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    statusCode = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }

  static badRequest(code: string, message: string): AppError {
    return new AppError(code, message, 400);
  }

  static authRequired(message = 'Sign in to use this endpoint.'): AppError {
    return new AppError('auth_required', message, 401);
  }

  static forbidden(message = 'You do not have permission to do that.'): AppError {
    return new AppError('forbidden', message, 403);
  }

  static notFound(message = 'Not found.'): AppError {
    return new AppError('not_found', message, 404);
  }

  static conflict(
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ): AppError {
    return new AppError(code, message, 409, details);
  }
}

export function toEnvelope(
  code: string,
  message: string,
  requestId: string,
  details?: Record<string, unknown>,
): ErrorEnvelope {
  return details ? { code, message, request_id: requestId, details } : { code, message, request_id: requestId };
}
