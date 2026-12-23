import { useRef, useState } from 'react';
import {
  PendingToolOutputContext,
  type PendingToolOutput,
} from '@/components/chat/tools/common/ToolCard/PendingToolOutputContext';
import { getToolComponent } from '@/components/chat/tools/registry';
import { LiveToolSourceContext, type LiveToolSource } from '@/contexts/LiveToolSourceContext';
import { useMountEffect } from '@/hooks/useMountEffect';
import { chatService } from '@/services/chatService';
import type { AgentKind, AssistantStreamEvent } from '@/types/chat.types';
import type { ToolAggregate } from '@/types/tools.types';
import type { ToolComponent } from '@/types/ui.types';
import { buildSegments } from './segmentBuilder';

interface LiveToolOutputProps {
  tool: ToolAggregate;
  source: LiveToolSource;
  Card: ToolComponent;
  agentKind?: AgentKind;
  // For a Card without a row to open: showing it is the user's request for its output.
  loadOnMount?: boolean;
}

// A step that finished after `saved` was taken still lacks its output.
const lacksOutput = (
  tool: ToolAggregate,
  agentKind?: AgentKind,
  saved?: ToolAggregate | null,
): boolean => {
  const { inputOnly, resultOnFailure } = getToolComponent(tool.name, agentKind);
  return (
    (!inputOnly &&
      (!saved || saved.status === 'started') &&
      (tool.status === 'completed' ||
        (tool.status === 'failed' && (!tool.error || resultOnFailure === true))) &&
      tool.result === undefined &&
      !tool.images?.length) ||
    tool.children.some((child) =>
      lacksOutput(
        child,
        agentKind,
        saved?.children.find(({ id }) => id === child.id),
      ),
    )
  );
};

const hasOutput = (tool: ToolAggregate): boolean =>
  tool.result != null || !!tool.images?.length || !!tool.error || tool.children.some(hasOutput);

const findTool = (events: AssistantStreamEvent[], id: string): ToolAggregate | undefined =>
  buildSegments(
    events.map((event) =>
      'tool' in event && event.tool.id === id
        ? { ...event, tool: { ...event.tool, parent_id: undefined } }
        : event,
    ),
  )
    .flatMap((segment) => (segment.kind === 'tool' ? segment.tool : []))
    .find((tool) => tool.id === id);

// The live tool keeps its own status and children: the stream moves past the saved copy.
const withOutput = (tool: ToolAggregate, saved: ToolAggregate): ToolAggregate => ({
  ...tool,
  result: tool.result ?? saved.result,
  images: tool.images ?? saved.images,
  error: tool.error ?? saved.error,
  children: tool.children.map((child) => {
    const savedChild = saved.children.find(({ id }) => id === child.id);
    return savedChild ? withOutput(child, savedChild) : child;
  }),
});

export function LiveToolOutput({
  tool,
  source,
  Card,
  agentKind,
  loadOnMount = false,
}: LiveToolOutputProps) {
  const [status, setStatus] = useState<PendingToolOutput['status']>('idle');
  const [saved, setSaved] = useState<ToolAggregate | null>(null);
  const requestRef = useRef<AbortController | null>(null);

  const load = async () => {
    if (status === 'loading' || !lacksOutput(tool, agentKind, saved)) return;
    const request = new AbortController();
    requestRef.current = request;
    setStatus('loading');
    try {
      const { events } = await chatService.getMessageRender(
        source.chatId,
        source.messageId,
        tool.id,
        request.signal,
      );
      if (request.signal.aborted) return;
      const loaded = findTool(events, tool.id);
      if (loaded && hasOutput(loaded)) {
        setSaved(loaded);
        setStatus('idle');
      } else {
        setStatus('empty');
      }
    } catch {
      if (!request.signal.aborted) setStatus('failed');
    }
  };

  useMountEffect(() => {
    if (loadOnMount) void load();
    return () => requestRef.current?.abort();
  });

  const pendingOutput = lacksOutput(tool, agentKind) ? { status, load: () => void load() } : null;

  return (
    <LiveToolSourceContext value={source}>
      <PendingToolOutputContext value={pendingOutput}>
        <Card
          tool={pendingOutput && saved ? withOutput(tool, saved) : tool}
          chatId={source.chatId}
        />
      </PendingToolOutputContext>
    </LiveToolSourceContext>
  );
}
