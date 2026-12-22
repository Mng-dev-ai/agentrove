// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { SettingsMobileHome } from './SettingsMobileHome';

it('shows the build stamp without a query client', () => {
  render(<SettingsMobileHome onSelect={vi.fn()} />);

  expect(screen.getByText(/^Build \S+ · .+$/)).toBeTruthy();
});
