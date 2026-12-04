import { ServiceError, AuthenticationError } from './ServiceError';
import { invalidateSessionAndRedirect } from '@/utils/authSession';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { ApiResponseError } from '@/lib/api';

const ERROR_MESSAGES = new Map<string, string>([
  ['LOGIN_BAD_CREDENTIALS', 'Invalid email or password'],
  ['LOGIN_USER_NOT_VERIFIED', 'Please verify your email before logging in'],
  ['REGISTER_USER_ALREADY_EXISTS', 'An account with this email already exists'],
  ['REGISTER_INVALID_PASSWORD', 'Password does not meet requirements'],
  ['RESET_PASSWORD_BAD_TOKEN', 'Invalid or expired reset token'],
  ['RESET_PASSWORD_INVALID_PASSWORD', 'Password does not meet requirements'],
  ['VERIFY_USER_BAD_TOKEN', 'Invalid or expired verification token'],
  ['VERIFY_USER_ALREADY_VERIFIED', 'Your email is already verified'],
  ['VERIFY_USER_TOKEN_EXPIRED', 'Verification link has expired'],
]);

function errorCode(serverCode: string | undefined, message: string): string {
  if (serverCode && serverCode !== 'HTTP_ERROR') {
    return serverCode;
  }
  return ERROR_MESSAGES.has(message) ? message : 'API_ERROR';
}

function displayMessage(code: string | undefined, message: string): string {
  return (code && ERROR_MESSAGES.get(code)) || message || 'An unexpected error occurred';
}

interface ServiceCallOptions {
  signal?: AbortSignal;
}

export async function serviceCall<T>(
  fn: () => Promise<T>,
  options: ServiceCallOptions = {},
): Promise<T> {
  try {
    if (options.signal?.aborted) {
      throw new ServiceError('Request aborted', 'ABORTED');
    }

    return await fn();
  } catch (error) {
    throw handleServiceError(error);
  }
}

export async function withAuth<T>(
  fn: () => Promise<T>,
  options: ServiceCallOptions = {},
): Promise<T> {
  try {
    return await serviceCall(fn, options);
  } catch (error) {
    if (error instanceof AuthenticationError) {
      handleAuthError();
    }
    throw error;
  }
}

export function withMachineAuth<T>(
  machineId: string,
  fn: () => Promise<T>,
  options: ServiceCallOptions = {},
): Promise<T> {
  return machineId === LOCAL_MACHINE_ID ? withAuth(fn, options) : serviceCall(fn, options);
}

export function ensureResponse<T>(
  value: T | null | undefined,
  message = 'Invalid response from server',
): T {
  if (value === null || value === undefined) {
    throw new ServiceError(message, 'EMPTY_RESPONSE');
  }
  return value;
}

function handleServiceError(error: unknown): ServiceError {
  if (error instanceof ServiceError) {
    error.message = displayMessage(error.code, error.message);
    return error;
  }

  if (error instanceof Error) {
    const { status, details } = error as Partial<ApiResponseError>;
    const { code } = error as { code?: unknown };

    if (status === 401) {
      return new AuthenticationError();
    }

    const resolvedCode = errorCode(typeof code === 'string' ? code : undefined, error.message);
    return new ServiceError(
      displayMessage(resolvedCode, error.message),
      resolvedCode,
      details,
      status,
    );
  }

  return ServiceError.fromResponse(error);
}

export function buildQueryString(
  params?: Record<string, string | number | boolean | undefined | null>,
): string {
  if (!params) return '';

  const searchParams = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null) {
      searchParams.append(key, String(value));
    }
  });

  const queryString = searchParams.toString();
  return queryString ? `?${queryString}` : '';
}

function handleAuthError(): void {
  invalidateSessionAndRedirect();
}
