import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/primitives/Button/Button';
import { ToolCardExpandedContext } from '@/components/chat/tools/common/ToolCard/ToolCardExpandedContext';
import { getToolComponent } from '@/components/chat/tools/registry';
import { LiveToolSourceContext, type LiveToolSource } from '@/contexts/LiveToolSourceContext';
import { chatService } from '@/services/chatService';
import type { AgentKind, AssistantStreamEvent } from '@/types/chat.types';
import type { ToolAggregate } from '@/types/tools.types';
import type { ToolComponent } from '@/types/ui.types';
import { buildSegments } from './segmentBuilder';
import styles from './LiveToolOutput.module.scss';

type LoadState =
  | { status: 'idle' | 'loading' | 'failed' | 'empty' }
  | { status: 'loaded'; tool: ToolAggregate };

interface LiveToolOutputProps {
  tool: ToolAggregate;
  source: LiveToolSource;
  Card: ToolComponent;
  agentKind?: AgentKind;
}

const lacksOutput = (tool: ToolAggregate, agentKind?: AgentKind): boolean => {
  const { inputOnly, resultOnFailure } = getToolComponent(tool.name, agentKind);
  return (
    (!inputOnly &&
      (tool.status === 'completed' ||
        (tool.status === 'failed' && (!tool.error || resultOnFailure === true))) &&
      tool.result === undefined &&
      !tool.images?.length) ||
    tool.children.some((child) => lacksOutput(child, agentKind))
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

export function LiveToolOutput({ tool, source, Card, agentKind }: LiveToolOutputProps) {
  const [output, setOutput] = useState<LoadState>({ status: 'idle' });
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => () => requestRef.current?.abort(), []);

  const load = async () => {
    const request = new AbortController();
    requestRef.current = request;
    setOutput({ status: 'loading' });
    try {
      const { events } = await chatService.getMessageRender(
        source.chatId,
        source.messageId,
        tool.id,
        request.signal,
      );
      if (request.signal.aborted) return;
      const saved = findTool(events, tool.id);
      setOutput(
        saved && hasOutput(saved) ? { status: 'loaded', tool: saved } : { status: 'empty' },
      );
    } catch {
      if (!request.signal.aborted) setOutput({ status: 'failed' });
    }
  };

  const discard = () => {
    requestRef.current?.abort();
    setOutput({ status: 'idle' });
  };

  const offersLoad = lacksOutput(tool, agentKind);
  const saved = offersLoad && output.status === 'loaded' ? output.tool : null;

  return (
    <LiveToolSourceContext value={source}>
      <ToolCardExpandedContext value={saved !== null}>
        <Card tool={saved ? withOutput(tool, saved) : tool} chatId={source.chatId} />
      </ToolCardExpandedContext>
      {offersLoad && (
        <p className={styles.status}>
          {output.status === 'idle' && <Action label="Load output" onClick={() => void load()} />}
          {output.status === 'loading' && (
            <>
              Loading… <Action label="Cancel" onClick={discard} />
            </>
          )}
          {output.status === 'failed' && (
            <>
              Couldn&apos;t load this step&apos;s output.{' '}
              <Action label="Retry" onClick={() => void load()} />
            </>
          )}
          {output.status === 'empty' && (
            <>
              No saved output for this step. <Action label="Retry" onClick={() => void load()} />
            </>
          )}
          {output.status === 'loaded' && <Action label="Hide" onClick={discard} />}
        </p>
      )}
    </LiveToolSourceContext>
  );
}

function Action({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button type="button" variant="unstyled" onClick={onClick} className={styles.action}>
      {label}
    </Button>
  );
}
