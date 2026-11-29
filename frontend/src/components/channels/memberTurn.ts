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
// restarts the post, so a channel row's content is the text since the last reset.
export function memberTurnSplit(events: readonly AssistantStreamEvent[]): {
  trace: AssistantStreamEvent[];
  post: AssistantStreamEvent[];
} {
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
  return {
    trace: events.filter((event) => TRACE_EVENT_TYPES.has(event.type) && !inPost.has(event)),
    post,
  };
}
