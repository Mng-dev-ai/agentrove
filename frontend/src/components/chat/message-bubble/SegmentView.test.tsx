// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { SegmentView } from './SegmentView';

function renderText(mentions?: 'all') {
  render(
    <SegmentView
      segment={{ kind: 'text', id: 'text-0', text: 'see /tmp/x/spec.md' }}
      isActiveThinking={false}
      isActiveText={false}
      isLastBotMessage={false}
      mentions={mentions}
    />,
  );
}

afterEach(() => {
  cleanup();
});

describe('SegmentView text', () => {
  it('links file paths in agent text only', () => {
    renderText();
    expect(screen.getByRole('button', { name: '/tmp/x/spec.md' })).toBeTruthy();
    cleanup();
    renderText('all');
    expect(screen.queryByRole('button', { name: '/tmp/x/spec.md' })).toBeNull();
  });
});
