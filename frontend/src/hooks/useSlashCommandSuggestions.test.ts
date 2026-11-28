// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentKind } from '@/types/chat.types';
import type { SlashCommand } from '@/types/ui.types';
import { useSlashCommandSuggestions } from './useSlashCommandSuggestions';

describe('useSlashCommandSuggestions', () => {
  it('suggests nothing for an agent kind the resources response leaves out', () => {
    const builtinSlashCommands = {
      claude: [{ value: '/compact', label: 'compact', description: 'Compact' }],
    } as Record<AgentKind, SlashCommand[]>;

    const { result } = renderHook(() =>
      useSlashCommandSuggestions({
        message: '/',
        cursorPosition: 1,
        onSelect: vi.fn(),
        builtinSlashCommands,
        agentKind: 'codex',
      }),
    );

    expect(result.current.filteredCommands).toEqual([]);
    expect(result.current.hasSuggestions).toBe(false);
  });
});
