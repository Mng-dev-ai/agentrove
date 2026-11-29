import { describe, expect, it } from 'vitest';
import { memberTurnSplit } from './memberTurn';
import type { AssistantStreamEvent } from '@/types/chat.types';
import type { ToolEventPayload } from '@/types/tools.types';

const tool: ToolEventPayload = { id: 't1', name: 'Bash', title: 'Bash', status: 'started' };
const text = (value: string): AssistantStreamEvent => ({ type: 'assistant_text', text: value });
const thinking: AssistantStreamEvent = { type: 'assistant_thinking', thinking: 'hmm' };
const started: AssistantStreamEvent = { type: 'tool_started', tool };
const completed: AssistantStreamEvent = { type: 'tool_completed', tool };
const textA = text('A');
const textB = text('B');

describe('memberTurnSplit', () => {
  it.each([
    {
      name: 'text before a tool with no text after it stays the post',
      events: [textA, started, completed],
      trace: [started, completed],
      post: [textA],
    },
    {
      name: 'text after a tool restarts the post',
      events: [textA, started, completed, textB],
      trace: [textA, started, completed],
      post: [textB],
    },
    {
      name: 'thinking after the post is trace',
      events: [textA, thinking],
      trace: [thinking],
      post: [textA],
    },
    { name: 'text only', events: [textA], trace: [], post: [textA] },
  ])('$name', ({ events, trace, post }) => {
    expect(memberTurnSplit(events)).toEqual({ trace, post });
  });
});
