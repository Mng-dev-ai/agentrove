import { memo, Suspense, useContext, useLayoutEffect } from 'react';
import { MarkDown } from '@/components/ui/markdown/MarkDown';
import { useSmoothText } from '@/hooks/useSmoothText';
import { TextRevealContext } from '@/components/chat/chat-window/TextRevealContext';
import { ThinkingBlock } from './ThinkingBlock';
import { PromptSuggestions } from './PromptSuggestions';
import { PlanCard } from './PlanCard';
import { NoticeCard } from './NoticeCard';
import { MessageAttachments } from './MessageAttachments';
import { UserBubble } from './Message';
import { LiveToolOutput } from './LiveToolOutput';
import { getToolComponent } from '@/components/chat/tools/registry';
import type { MessageSegment } from './segmentBuilder';
import type { AgentKind } from '@/types/chat.types';
import styles from './SegmentView.module.scss';

interface SegmentViewProps {
  segment: MessageSegment;
  chatId?: string;
  agentKind?: AgentKind;
  liveToolOutput?: { chatId: string; messageId: string };
  isActiveThinking: boolean;
  isActiveText: boolean;
  isLastBotMessage: boolean;
  onSuggestionSelect?: (suggestion: string) => void;
  mentions?: 'all' | ReadonlySet<string>;
}

function TextSegment({
  text,
  isActive,
  mentions,
}: {
  text: string;
  isActive: boolean;
  mentions?: 'all' | ReadonlySet<string>;
}) {
  // The segment receiving stream output reveals its text word-by-word instead
  // of jumping a flush-sized chunk at a time, and finishes what it holds at that pace
  // once output moves on or the stream ends.
  const reveal = useContext(TextRevealContext);
  const [smoothText, revealing] = useSmoothText(
    text,
    isActive && !reveal?.streamEnded,
    reveal !== null,
  );
  const begin = reveal?.begin;
  const end = reveal?.end;
  useLayoutEffect(() => {
    if (!revealing || !begin) return;
    begin();
    return end;
  }, [revealing, begin, end]);
  return (
    <div className={styles['text-segment']}>
      <MarkDown
        content={smoothText}
        streaming={revealing}
        mentions={mentions}
        // User text keeps the tighter leading; replies take the looser prose leading
        prose={mentions !== 'all'}
        filePaths={mentions !== 'all'}
      />
    </div>
  );
}

export function ToolPlaceholder() {
  return <div className={styles['tool-placeholder']} />;
}

export const SegmentView = memo(function SegmentView({
  segment,
  chatId,
  agentKind,
  liveToolOutput,
  isActiveThinking,
  isActiveText,
  isLastBotMessage,
  onSuggestionSelect,
  mentions,
}: SegmentViewProps) {
  // Memoized so stream flushes only re-render segments whose object identity
  // changed — MessageRenderer keeps unchanged segments referentially stable.
  switch (segment.kind) {
    case 'text':
      return <TextSegment text={segment.text} isActive={isActiveText} mentions={mentions} />;
    case 'steering':
      return (
        <div className={styles['steering-segment']}>
          {segment.appNotice ? (
            <NoticeCard text={segment.text} />
          ) : (
            <UserBubble>
              <MessageAttachments attachments={segment.attachments} chatId={chatId} />
              <MarkDown content={segment.text} mentions="all" />
            </UserBubble>
          )}
        </div>
      );
    case 'thinking':
      return (
        <div className={styles['thinking-segment']}>
          <ThinkingBlock content={segment.text} isActiveThinking={isActiveThinking} />
        </div>
      );
    case 'tool': {
      const Component = getToolComponent(segment.tool.name, agentKind);
      return (
        <div className={styles['tool-segment']}>
          <Suspense fallback={<ToolPlaceholder />}>
            {liveToolOutput ? (
              <LiveToolOutput
                tool={segment.tool}
                source={liveToolOutput}
                Card={Component}
                agentKind={agentKind}
              />
            ) : (
              <Component tool={segment.tool} chatId={chatId} />
            )}
          </Suspense>
        </div>
      );
    }
    case 'suggestions':
      if (!isLastBotMessage || !onSuggestionSelect) return null;
      return <PromptSuggestions suggestions={segment.suggestions} onSelect={onSuggestionSelect} />;
    case 'plan':
      return (
        <div className={styles['tool-segment']}>
          <PlanCard entries={segment.entries} />
        </div>
      );
    default:
      return null;
  }
});
