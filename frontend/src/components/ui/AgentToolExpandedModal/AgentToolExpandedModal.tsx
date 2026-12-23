import { useContext, useEffect, useMemo, useState, Suspense } from 'react';
import clsx from 'clsx';
import { Button } from '@/components/ui/primitives/Button/Button';
import { BaseModal } from '@/components/ui/shared/BaseModal/BaseModal';
import { ModalHeader } from '@/components/ui/shared/ModalHeader/ModalHeader';
import { Spinner } from '@/components/ui/primitives/Spinner/Spinner';
import { FloatingTooltip } from '@/components/ui/FloatingTooltip/FloatingTooltip';
import type { ToolAggregate } from '@/types/tools.types';
import { AgentToolsContext } from '@/contexts/AgentToolsContext';
import { LiveToolSourceContext } from '@/contexts/LiveToolSourceContext';
import { LiveToolOutput } from '@/components/chat/message-bubble/LiveToolOutput';
import { PendingToolOutputContext } from '@/components/chat/tools/common/ToolCard/PendingToolOutputContext';
import { PendingToolOutputStatus } from '@/components/chat/tools/common/ToolCard/PendingToolOutputStatus';
import { statusIndicator } from '@/components/chat/tools/common/statusIndicator';
import { getToolComponent } from '@/components/chat/tools/registry';
import { extractResultText } from '@/utils/agentTool';
import styles from './AgentToolExpandedModal.module.scss';

interface AgentToolExpandedModalProps {
  agents: ToolAggregate[];
  initialAgentId: string;
  onClose: () => void;
}

const agentType = (agent: ToolAggregate): string =>
  (agent.input?.subagent_type as string | undefined) ??
  (agent.input?.agent as string | undefined) ??
  'general-purpose';

export function AgentToolExpandedModal({
  agents,
  initialAgentId,
  onClose,
}: AgentToolExpandedModalProps) {
  const liveSource = useContext(LiveToolSourceContext);
  const [selectedId, setSelectedId] = useState(initialAgentId);

  const selectedAgent = agents.find((a) => a.id === selectedId);

  if (!selectedAgent) {
    throw new Error('AgentToolExpandedModal requires a selected agent');
  }

  const description = selectedAgent.input?.description as string | undefined;
  const subagentType = agentType(selectedAgent);

  const hasSidebar = agents.length > 1;

  return (
    <BaseModal isOpen={true} onClose={onClose} size="4xl" ariaLabel="Subagent detail view">
      <ModalHeader title={hasSidebar ? 'Subagents' : `Agent — ${subagentType}`} onClose={onClose} />
      <div className={styles.layout}>
        {hasSidebar && (
          <div className={styles.sidebar}>
            {agents.map((agent) => {
              const type = agentType(agent);
              const desc = agent.input?.description as string | undefined;
              const isSelected = agent.id === selectedAgent.id;
              return (
                <Button
                  variant="unstyled"
                  key={agent.id}
                  type="button"
                  onClick={() => setSelectedId(agent.id)}
                  className={clsx(
                    styles['sidebar-item'],
                    isSelected && styles['sidebar-item--selected'],
                  )}
                >
                  {statusIndicator[agent.status]}
                  <div className={styles['sidebar-item-body']}>
                    <FloatingTooltip content={type} className={styles['tooltip-slot']}>
                      <div className={styles['sidebar-item-title']}>{type}</div>
                    </FloatingTooltip>
                    {desc && (
                      <FloatingTooltip content={desc} className={styles['tooltip-slot']}>
                        <div className={styles['sidebar-item-desc']}>{desc}</div>
                      </FloatingTooltip>
                    )}
                  </div>
                </Button>
              );
            })}
          </div>
        )}

        <div className={styles.detail}>
          <div className={styles['detail-head']}>
            {!hasSidebar && statusIndicator[selectedAgent.status]}
            <span className={styles['detail-type']}>{subagentType}</span>
            {description && <span className={styles['detail-desc']}>— {description}</span>}
          </div>

          {liveSource ? (
            <LiveToolOutput
              key={selectedAgent.id}
              tool={selectedAgent}
              source={liveSource}
              Card={AgentDetail}
            />
          ) : (
            <AgentDetail tool={selectedAgent} />
          )}
        </div>
      </div>
    </BaseModal>
  );
}

function AgentDetail({ tool }: { tool: ToolAggregate }) {
  const liveSource = useContext(LiveToolSourceContext);
  const pendingOutput = useContext(PendingToolOutputContext);
  // This view has no row to open: showing it is the user's request for the output.
  useEffect(() => {
    if (pendingOutput?.status === 'idle') pendingOutput.load();
  }, [pendingOutput]);
  const childAgentTools = useMemo(
    () =>
      tool.children.filter((c) => c.name === 'Agent' || c.name === 'subagent' || c.name === 'task'),
    [tool.children],
  );

  const prompt = tool.input?.prompt as string | undefined;
  const result = extractResultText(tool.result);

  return (
    <>
      {prompt && (
        <div>
          <h4 className={styles['section-header']}>Prompt</h4>
          <div className={styles['code-block']}>{prompt}</div>
        </div>
      )}

      {tool.children.length > 0 && (
        <div>
          <h4 className={styles['section-header']}>Tool activity ({tool.children.length})</h4>
          <AgentToolsContext value={childAgentTools}>
            <PendingToolOutputContext value={null}>
              <div className={styles['tool-list']}>
                {tool.children.map((child) => {
                  const Component = getToolComponent(child.name);
                  return (
                    <Suspense
                      key={child.id}
                      fallback={<Spinner size="sm" className={styles.empty} />}
                    >
                      <div className={styles['tool-item']}>
                        <Component tool={child} />
                      </div>
                    </Suspense>
                  );
                })}
              </div>
            </PendingToolOutputContext>
          </AgentToolsContext>
        </div>
      )}

      {result && (
        <div>
          <h4 className={styles['section-header']}>Result</h4>
          <div className={styles['code-block']}>{result}</div>
        </div>
      )}

      {pendingOutput && <PendingToolOutputStatus {...pendingOutput} />}

      {tool.status === 'failed' && tool.error && (
        <div>
          <h4 className={clsx(styles['section-header'], styles['section-header--error'])}>Error</h4>
          <div className={styles['error-block']}>{tool.error}</div>
        </div>
      )}

      {tool.status === 'started' && (
        <div className={styles.running}>
          <Spinner size="sm" className={styles.empty} />
          Agent is still running…
        </div>
      )}

      {!liveSource &&
        !prompt &&
        tool.children.length === 0 &&
        !result &&
        tool.status !== 'started' &&
        tool.status !== 'failed' && (
          <p className={styles.empty}>No details available for this agent.</p>
        )}
    </>
  );
}
