import type { AssistantStreamEvent } from '@/types/chat.types';

const TRACE_EVENT_TYPES = new Set([
  'assistant_thinking',
  'assistant_text',
  'tool_started',
  'tool_completed',
  'tool_failed',
  'plan',
]);

// Replays the channel engine's segment rule: the first text after a tool_started
// restarts the post (the row's content), which is left out of the trace.
// frontend/src/test/channelSegments.json holds both sides to the same cases.
export function memberTurnTrace(events: readonly AssistantStreamEvent[]): AssistantStreamEvent[] {
  let post: AssistantStreamEvent[] = [];
  let resetSegment = false;
  for (const event of events) {
    if (event.type === 'tool_started') {
      resetSegment = true;
    } else if (event.type === 'assistant_text') {
      if (resetSegment) {
        post = [];
        resetSegment = false;
      }
      post.push(event);
    }
  }
  const inPost = new Set(post);
  return events.filter((event) => TRACE_EVENT_TYPES.has(event.type) && !inPost.has(event));
}
