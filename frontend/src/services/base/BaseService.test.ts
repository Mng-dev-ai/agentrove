import { describe, expect, it, vi } from 'vitest';

import { AuthenticationError, NetworkError, ServiceError } from './ServiceError';
import { serviceCall } from './BaseService';

describe('serviceCall', () => {
  it('passes NetworkError through unchanged', async () => {
    const error = new NetworkError();
    const request = () => Promise.reject(error);

    await expect(serviceCall(request)).rejects.toBe(error);
  });

  it.each([500, 502, 503, 504])('does not retry a %i response', async (status) => {
    const request = vi.fn(() =>
      Promise.reject(new ServiceError('Docker unavailable', undefined, {}, status)),
    );

    await expect(serviceCall(request)).rejects.toMatchObject({ status });
    expect(request).toHaveBeenCalledOnce();
  });

  it('carries the server code, details and status, mapping a known code to its text', async () => {
    const error = Object.assign(new Error('RESET_PASSWORD_BAD_TOKEN'), {
      status: 400,
      code: 'RESET_PASSWORD_BAD_TOKEN',
      details: { field: 'token' },
    });

    await expect(serviceCall(() => Promise.reject(error))).rejects.toMatchObject({
      message: 'Invalid or expired reset token',
      code: 'RESET_PASSWORD_BAD_TOKEN',
      details: { field: 'token' },
      status: 400,
    });
  });

  it.each([
    [undefined, 'Workspace is busy'],
    ['HTTP_ERROR', 'Workspace is busy'],
    ['HTTP_ERROR', 'Token RESET_PASSWORD_BAD_TOKEN was rejected'],
  ])('keeps the message of a %s error with code API_ERROR', async (code, message) => {
    const error = Object.assign(new Error(message), { status: 400, code });

    await expect(serviceCall(() => Promise.reject(error))).rejects.toMatchObject({
      message,
      code: 'API_ERROR',
      status: 400,
    });
  });

  it('maps an older backend code sent as the message', async () => {
    const error = Object.assign(new Error('RESET_PASSWORD_BAD_TOKEN'), {
      status: 400,
      code: 'HTTP_ERROR',
    });

    await expect(serviceCall(() => Promise.reject(error))).rejects.toMatchObject({
      message: 'Invalid or expired reset token',
      code: 'RESET_PASSWORD_BAD_TOKEN',
    });
  });

  it('ignores the numeric code of a DOMException', async () => {
    const error = new DOMException('Aborted', 'AbortError');

    await expect(serviceCall(() => Promise.reject(error))).rejects.toMatchObject({
      code: 'API_ERROR',
    });
  });

  it('turns a 401 into AuthenticationError', async () => {
    const error = Object.assign(new Error('Not authenticated'), {
      status: 401,
      code: 'HTTP_ERROR',
    });

    await expect(serviceCall(() => Promise.reject(error))).rejects.toBeInstanceOf(
      AuthenticationError,
    );
  });
});
