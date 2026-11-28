// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SlashCommand } from '@/types/ui.types';
import { SlashCommandsPanel } from './SlashCommandsPanel';

const compact: SlashCommand = {
  value: '/compact',
  label: 'compact',
  description: 'Summarize the conversation',
  hint: '[instructions]',
};
const status: SlashCommand = {
  value: '/status',
  label: 'status',
  description: 'Show status',
  hint: null,
};

describe('SlashCommandsPanel', () => {
  it('shows a command hint after its name and selects the command on click', () => {
    const onSelect = vi.fn();
    render(
      <SlashCommandsPanel
        suggestions={[compact, status]}
        highlightedIndex={-1}
        onSelect={onSelect}
      />,
    );

    const [compactRow, statusRow] = screen.getAllByRole('option');
    expect(compactRow.textContent).toBe('/compact[instructions]Summarize the conversation');
    expect(statusRow.children).toHaveLength(2);

    fireEvent.mouseDown(compactRow);
    expect(onSelect).toHaveBeenCalledWith(compact);
  });
});
