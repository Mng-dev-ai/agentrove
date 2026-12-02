import type { AssistantStreamEvent } from '@/types/chat.types';

export const PROMPT_SUGGESTIONS_RE = /<prompt_suggestions>[\s\S]*?<\/prompt_suggestions>/g;

export interface ContentRenderSnapshot {
  events?: AssistantStreamEvent[];
}

// Parallel textParts so getContentText() is a join, not an events scan.
// Seeded on reconnect so resumed streams append rather than restart.
export class StreamContentBuffer {
  private events: AssistantStreamEvent[];
  private textParts: string[];

  constructor(initialEvents: AssistantStreamEvent[] = [], initialText = '') {
    this.events = [...initialEvents];
    this.textParts = [];

    if (initialText) {
      this.textParts.push(initialText);
    } else if (initialEvents.length > 0) {
      for (const event of initialEvents) {
        if (event.type === 'assistant_text' && event.text) {
          this.textParts.push(event.text);
        }
      }
    }
  }

  push(event: AssistantStreamEvent): void {
    if (event.type === 'assistant_text' && event.text) {
      this.textParts.push(event.text);
    }
    // Merge token deltas into the tail so the event list grows per segment, not
    // per token. Replace rather than mutate — earlier snapshots share the object.
    const lastIndex = this.events.length - 1;
    const last = this.events[lastIndex];
    if (last?.type === 'assistant_text' && event.type === 'assistant_text') {
      this.events[lastIndex] = { type: 'assistant_text', text: last.text + event.text };
    } else if (last?.type === 'assistant_thinking' && event.type === 'assistant_thinking') {
      this.events[lastIndex] = {
        type: 'assistant_thinking',
        thinking: last.thinking + event.thinking,
      };
    } else {
      this.events.push(event);
    }
  }

  getEvents(): AssistantStreamEvent[] {
    return this.events;
  }

  getContentText(): string {
    return this.textParts.join('');
  }

  snapshot(): ContentRenderSnapshot {
    return { events: [...this.events] };
  }
}

export const extractAssistantText = (events: AssistantStreamEvent[]): string => {
  const raw = events
    .filter((event) => event.type === 'assistant_text')
    .map((event) => event.text)
    .join('');
  return raw.replace(PROMPT_SUGGESTIONS_RE, '').trimEnd();
};
