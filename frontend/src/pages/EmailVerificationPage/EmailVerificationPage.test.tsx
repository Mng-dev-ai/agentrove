// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import toast from 'react-hot-toast';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authService } from '@/services/authService';
import { useAuthStore } from '@/store/authStore';
import type { User } from '@/types/user.types';
import { EmailVerificationPage } from './EmailVerificationPage';

vi.mock('react-hot-toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));

beforeEach(() => useAuthStore.setState({ isAuthenticated: true }));
afterEach(() => {
  vi.restoreAllMocks();
  useAuthStore.setState({ isAuthenticated: false });
});

function openLink() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/verify-email?token=t1&email=a@example.com']}>
        <Routes>
          <Route path="/" element={<p>home</p>} />
          <Route path="/verify-email" element={<EmailVerificationPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it('confirms a verified link to a signed-in user', async () => {
  const verify = vi.spyOn(authService, 'verifyEmail').mockResolvedValue({} as User);
  openLink();

  expect(await screen.findByText('home')).toBeTruthy();
  expect(verify).toHaveBeenCalledExactlyOnceWith({ token: 't1' });
  await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Email verified'));
});

it('tells a signed-in user why a link failed', async () => {
  vi.spyOn(authService, 'verifyEmail').mockRejectedValue(
    new Error('Verification link has expired'),
  );
  openLink();

  expect(await screen.findByText('home')).toBeTruthy();
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Verification link has expired'));
});
