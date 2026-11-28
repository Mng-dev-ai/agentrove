// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentKind } from '@/types/chat.types';
import type { SlashCommand } from '@/types/ui.types';
import { matchSlashCommands, useSlashCommandSuggestions } from './useSlashCommandSuggestions';

const command = (value: string): SlashCommand => ({ value, label: value.slice(1) });

describe('matchSlashCommands', () => {
  it('lists name-prefix matches before last-segment matches', () => {
    const commands = [command('/anthropic-skills:xlsx'), command('/xlsx-tools')];

    expect(matchSlashCommands(commands, 'xlsx').map((c) => c.value)).toEqual([
      '/xlsx-tools',
      '/anthropic-skills:xlsx',
    ]);
  });

  it('matches a codex skill with or without its $ sigil', () => {
    const commands = [command('/compact'), command('$demo')];

    expect(matchSlashCommands(commands, 'de').map((c) => c.value)).toEqual(['$demo']);
    expect(matchSlashCommands(commands, '$de').map((c) => c.value)).toEqual(['$demo']);
  });

  it('lists a command matching both ways once', () => {
    const commands = [
      command('/mcp:figma:create_design_system_rules'),
      command('/mcp:mcp-reconnect'),
    ];

    expect(matchSlashCommands(commands, 'mcp').map((c) => c.value)).toEqual([
      '/mcp:figma:create_design_system_rules',
      '/mcp:mcp-reconnect',
    ]);
  });
});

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
