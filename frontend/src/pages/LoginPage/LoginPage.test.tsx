// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoginPage } from './LoginPage';

const fetchMock = vi.fn<typeof fetch>();

function renderLogin() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/login']}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/verify-email" element={<p>Verify email page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function submitLogin(errorBody: Record<string, unknown>) {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(errorBody), { status: 400 }));
  renderLogin();
  fireEvent.change(screen.getByLabelText('Email address'), {
    target: { value: 'new@example.com' },
  });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password123' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('LoginPage', () => {
  beforeEach(() => {
    sessionStorage.clear();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends an unverified user to email verification', async () => {
    submitLogin({
      detail: 'Please verify your email before logging in',
      message: 'Please verify your email before logging in',
      error_code: 'EMAIL_NOT_VERIFIED',
    });

    expect(await screen.findByText('Verify email page')).toBeTruthy();
    expect(sessionStorage.getItem('pending_verification_email')).toBe('new@example.com');
  });

  it('shows a plain error without leaving the page', async () => {
    submitLogin({
      detail: 'Please verify your email before logging in',
      message: 'Please verify your email before logging in',
      error_code: 'HTTP_ERROR',
    });

    expect(await screen.findByText('Please verify your email before logging in')).toBeTruthy();
    expect(screen.queryByText('Verify email page')).toBeNull();
    expect(sessionStorage.getItem('pending_verification_email')).toBeNull();
  });
});
