import { useCallback, useMemo, useRef } from 'react';
import { useSuggestionBase } from './useSuggestionBase';
import { parseTokenQuery } from '@/utils/mentionParser';
import type { SlashCommand } from '@/types/ui.types';
import type { AgentKind } from '@/types/chat.types';

const NO_COMMANDS: SlashCommand[] = [];

interface UseSlashCommandOptions {
  message: string;
  cursorPosition: number;
  onSelect: (command: SlashCommand, commandStartPos: number, commandEndPos: number) => void;
  builtinSlashCommands: Record<AgentKind, SlashCommand[]>;
  agentKind: AgentKind;
}

export const matchSlashCommands = (commands: SlashCommand[], query: string): SlashCommand[] => {
  if (!query) return commands;
  const primary: SlashCommand[] = [];
  const secondary: SlashCommand[] = [];
  for (const command of commands) {
    const value = command.value.toLowerCase();
    const bare = value.slice(1);
    const segment = bare.slice(bare.lastIndexOf(':') + 1);
    if (bare.startsWith(query) || value.startsWith(query)) {
      primary.push(command);
    } else if (segment !== bare && segment.startsWith(query)) {
      secondary.push(command);
    }
  }
  return [...primary, ...secondary];
};

export const useSlashCommandSuggestions = ({
  message,
  cursorPosition,
  onSelect,
  builtinSlashCommands,
  agentKind,
}: UseSlashCommandOptions) => {
  const allCommands = builtinSlashCommands[agentKind] ?? NO_COMMANDS;

  const { isActive, query, tokenStartPos, tokenEndPos } = parseTokenQuery(
    message,
    cursorPosition,
    '/',
  );

  const filteredCommands = useMemo(() => {
    if (!isActive) return [];
    return matchSlashCommands(allCommands, query);
  }, [isActive, query, allCommands]);

  const hasSuggestions = filteredCommands.length > 0;

  const tokenStartPosRef = useRef(tokenStartPos);
  tokenStartPosRef.current = tokenStartPos;
  const tokenEndPosRef = useRef(tokenEndPos);
  tokenEndPosRef.current = tokenEndPos;

  const handleSelect = useCallback(
    (command: SlashCommand) => {
      if (tokenStartPosRef.current === -1) return;
      onSelect(command, tokenStartPosRef.current, tokenEndPosRef.current);
    },
    [onSelect],
  );

  const { highlightedIndex, selectItem, handleKeyDown } = useSuggestionBase({
    suggestions: filteredCommands,
    hasSuggestions,
    onSelect: handleSelect,
  });

  return {
    filteredCommands,
    highlightedIndex,
    hasSuggestions,
    selectCommand: selectItem,
    handleKeyDown,
  } as const;
};
