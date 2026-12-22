import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/primitives/Button/Button';
import { ToolCardExpandedContext } from '@/components/chat/tools/common/ToolCard/ToolCardExpandedContext';
import { getToolComponent } from '@/components/chat/tools/registry';
import { AgentToolsContext } from '@/contexts/AgentToolsContext';
import { chatService } from '@/services/chatService';
import type { AgentKind } from '@/types/chat.types';
import type { ToolAggregate } from '@/types/tools.types';
import type { ToolComponent } from '@/types/ui.types';
import { buildSegments } from './segmentBuilder';
import styles from './LiveToolOutput.module.scss';

type LoadState =
  | { status: 'idle' | 'loading' | 'failed' | 'empty' }
  | { status: 'loaded'; tool: ToolAggregate };

interface LiveToolOutputProps {
  tool: ToolAggregate;
  source: { chatId: string; messageId: string };
  Card: ToolComponent;
  agentKind?: AgentKind;
}

const lacksOutput = (tool: ToolAggregate, agentKind?: AgentKind): boolean =>
  (!getToolComponent(tool.name, agentKind).inputOnly &&
    (tool.status === 'completed' || (tool.status === 'failed' && !tool.error)) &&
    tool.result === undefined &&
    !tool.images?.length) ||
  tool.children.some((child) => lacksOutput(child, agentKind));

const hasOutput = (tool: ToolAggregate): boolean =>
  tool.result != null || !!tool.images?.length || !!tool.error || tool.children.some(hasOutput);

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
        request.signal,
      );
      if (request.signal.aborted) return;
      const saved = buildSegments(events).find(
        (segment) => segment.kind === 'tool' && segment.tool.id === tool.id,
      );
      setOutput(
        saved?.kind === 'tool' && hasOutput(saved.tool)
          ? { status: 'loaded', tool: saved.tool }
          : { status: 'empty' },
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

  return (
    <>
      {offersLoad && output.status === 'loaded' ? (
        <AgentToolsContext value={[output.tool]}>
          <ToolCardExpandedContext value={true}>
            <Card tool={output.tool} chatId={source.chatId} />
          </ToolCardExpandedContext>
        </AgentToolsContext>
      ) : (
        <Card tool={tool} chatId={source.chatId} />
      )}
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
    </>
  );
}

function Action({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button type="button" variant="unstyled" onClick={onClick} className={styles.action}>
      {label}
    </Button>
  );
}
