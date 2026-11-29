import { describe, expect, it } from 'vitest';
import channelSegments from '@/test/channelSegments.json';
import { memberTurnTrace } from './memberTurn';
import type { AssistantStreamEvent } from '@/types/chat.types';

interface SegmentCase {
  name: string;
  events: AssistantStreamEvent[];
  post: string;
  trace: number[];
}

const CASES = channelSegments as SegmentCase[];

describe('memberTurnTrace', () => {
  it.each(CASES)('$name', ({ events, post, trace }) => {
    expect(memberTurnTrace(events)).toEqual(trace.map((index) => events[index]));
    const postText = events.flatMap((event, index) =>
      event.type === 'assistant_text' && !trace.includes(index) ? [event.text] : [],
    );
    expect(postText.join('')).toBe(post);
  });
});
