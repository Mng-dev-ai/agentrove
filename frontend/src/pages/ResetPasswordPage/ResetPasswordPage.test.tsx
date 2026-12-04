// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResetPasswordPage } from './ResetPasswordPage';

const fetchMock = vi.fn<typeof fetch>();

function submitReset(errorBody: Record<string, unknown>) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(errorBody), { status: 400 }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/reset-password?token=stale']}>
        <ResetPasswordPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'newpassword1' } });
  fireEvent.change(screen.getByLabelText('Confirm password'), {
    target: { value: 'newpassword1' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));
}

describe('ResetPasswordPage', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('offers a new reset link for a bad token', async () => {
    submitReset({
      detail: 'RESET_PASSWORD_BAD_TOKEN',
      message: 'RESET_PASSWORD_BAD_TOKEN',
      error_code: 'RESET_PASSWORD_BAD_TOKEN',
    });

    expect(await screen.findByText('Invalid or expired reset token')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Request a new reset link' })).toBeTruthy();
  });

  it('shows other errors without the reset link', async () => {
    const message = 'This token-bound request failed';
    submitReset({ detail: message, message, error_code: 'HTTP_ERROR' });

    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Request a new reset link' })).toBeNull();
  });
});
