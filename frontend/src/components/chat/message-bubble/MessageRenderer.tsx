import React, { memo } from 'react';
import { SegmentView } from './SegmentView';
import { TraceLoadState, WorkedRollup } from './WorkedRollup';
import { useMessageRenderQuery } from '@/hooks/queries/useChatQueries';
import {
  buildSegments,
  segmentsEqual,
  type MessageSegment,
  type SteeringSegment,
} from './segmentBuilder';
import { AgentToolsContext } from '@/contexts/AgentToolsContext';
import type { AgentKind, AssistantStreamEvent } from '@/types/chat.types';
import type { ToolAggregate } from '@/types/tools.types';

interface MessageRendererProps {
  events: AssistantStreamEvent[];
  // Set when `events` lack tool results; the full render is fetched before the
  // trace mounts.
  omittedToolResults?: { chatId: string; messageId: string };
  // Set instead when the turn is unsettled: each tool card loads its own output.
  liveToolOutput?: { chatId: string; messageId: string };
  // A running turn whose stream has not attached yet stays flat.
  awaitingStream?: boolean;
  isStreaming?: boolean;
  isCompleted?: boolean;
  chatId?: string;
  isLastBotMessage?: boolean;
  durationMs?: number | null;
  onSuggestionSelect?: (suggestion: string) => void;
  agentKind?: AgentKind;
  mentions?: 'all' | ReadonlySet<string>;
  // Roll up the trace even without a tail: the caller renders the answer below.
  rollUp?: boolean;
}

// A steering bubble stays visible and starts a new rollup for the work after it.
interface TraceGroup {
  steering: SteeringSegment | null;
  work: MessageSegment[];
  renderUi: MessageSegment[];
}

const isTraceSegment = (segment: MessageSegment): boolean =>
  segment.kind === 'tool' || segment.kind === 'thinking' || segment.kind === 'plan';

const isRenderUiSegment = (segment: MessageSegment): boolean =>
  segment.kind === 'tool' && segment.tool.name === 'mcp__agentrove__render_ui';

const movesToTrace = (segment: MessageSegment): boolean =>
  isTraceSegment(segment) && !isRenderUiSegment(segment);

export const MessageRenderer = memo(function MessageRenderer({
  events: initialEvents,
  omittedToolResults,
  liveToolOutput,
  awaitingStream = false,
  isStreaming = false,
  isCompleted = false,
  chatId,
  isLastBotMessage = false,
  durationMs = null,
  onSuggestionSelect,
  agentKind,
  mentions,
  rollUp = false,
}: MessageRendererProps) {
  const prevSegmentsRef = React.useRef<Map<string, MessageSegment>>(new Map());
  const [fullRenderRequested, setFullRenderRequested] = React.useState(false);
  const fullRender = useMessageRenderQuery(
    omittedToolResults?.chatId ?? '',
    omittedToolResults?.messageId ?? '',
    omittedToolResults !== undefined && fullRenderRequested,
  );
  const events = fullRender.data?.events ?? initialEvents;
  const awaitingFullRender = omittedToolResults !== undefined && !fullRender.data;
  const requestFullRender = React.useCallback(() => setFullRenderRequested(true), []);

  const { segments, activeThinkingId, activeTextId } = React.useMemo(() => {
    const builtSegments = buildSegments(events);

    // Reuse the previous object for any segment whose content didn't change so
    // memoized SegmentViews bail out — otherwise every stream flush re-renders
    // every completed tool/thinking/text segment, not just the growing tail.
    const previousById = prevSegmentsRef.current;
    const stableSegments = builtSegments.map((segment) => {
      const previous = previousById.get(segment.id);
      return previous && segmentsEqual(previous, segment) ? previous : segment;
    });
    prevSegmentsRef.current = new Map(stableSegments.map((segment) => [segment.id, segment]));

    // The live thinking indicator and the word-reveal animation apply only to
    // the segment currently receiving stream output — always the last segment,
    // gated on the last event's type so a late tool update on an earlier
    // segment doesn't masquerade as active thinking/typing.
    const lastEvent = events[events.length - 1];
    const lastSegment = stableSegments[stableSegments.length - 1];
    const thinkingId =
      isStreaming && lastEvent?.type === 'assistant_thinking' && lastSegment?.kind === 'thinking'
        ? lastSegment.id
        : null;
    const textId =
      isStreaming && lastEvent?.type === 'assistant_text' && lastSegment?.kind === 'text'
        ? lastSegment.id
        : null;

    return { segments: stableSegments, activeThinkingId: thinkingId, activeTextId: textId };
  }, [events, isStreaming]);

  const agentTools = React.useMemo(
    () =>
      segments.reduce<ToolAggregate[]>((acc, seg) => {
        // Claude `Agent` / opencode `subagent` (`task` before v2) — expand-modal sibling list.
        if (
          seg.kind === 'tool' &&
          (seg.tool.name === 'Agent' || seg.tool.name === 'subagent' || seg.tool.name === 'task')
        ) {
          acc.push(seg.tool);
        }
        return acc;
      }, []),
    [segments],
  );

  // Finished turns: collapsible work trace ends at last tool/thinking/plan, except that a
  // completed turn's final text always stays in the tail; streaming stays flat.
  const { traceSegments, tailSegments } = React.useMemo(() => {
    if (isStreaming || awaitingStream) return { traceSegments: [], tailSegments: segments };
    let traceEnd = -1;
    let lastText = -1;
    segments.forEach((segment, i) => {
      if (isTraceSegment(segment)) traceEnd = i;
      if (segment.kind === 'text') lastText = i;
    });
    if (traceEnd < 0) return { traceSegments: [], tailSegments: segments };
    const tailStart =
      isCompleted && lastText >= 0 ? Math.min(lastText, traceEnd + 1) : traceEnd + 1;
    const rest = segments.slice(tailStart);
    const lastMoved = rest.map(movesToTrace).lastIndexOf(true);
    const lastMovedSteering = rest
      .map((segment, i) => segment.kind === 'steering' && i < lastMoved)
      .lastIndexOf(true);
    // A steering bubble follows the work it prompted into the trace.
    const moved = (segment: MessageSegment, i: number) =>
      movesToTrace(segment) ||
      ((segment.kind === 'steering' || isRenderUiSegment(segment)) && i <= lastMovedSteering);
    return {
      traceSegments: [...segments.slice(0, tailStart), ...rest.filter(moved)],
      tailSegments: rest.filter((segment, i) => !moved(segment, i)),
    };
  }, [segments, isStreaming, awaitingStream, isCompleted]);
  // If a turn is cut off before an answer, the trace is the only visible content —
  // unless its tool results were omitted, where showing it would mean fetching
  // the full render on chat open, or it has steering bubbles, which stay visible.
  const rollUpTrace =
    traceSegments.length > 0 &&
    (rollUp ||
      tailSegments.length > 0 ||
      omittedToolResults !== undefined ||
      traceSegments.some((segment) => segment.kind === 'steering'));
  const traceGroups = React.useMemo(() => {
    const groups: TraceGroup[] = [{ steering: null, work: [], renderUi: [] }];
    for (const segment of traceSegments) {
      const group = groups[groups.length - 1];
      if (segment.kind === 'steering') {
        groups.push({ steering: segment, work: [], renderUi: [] });
      } else if (isRenderUiSegment(segment)) {
        group.renderUi.push(segment);
      } else {
        group.work.push(segment);
      }
    }
    return groups;
  }, [traceSegments]);
  const durationGroup = traceGroups.find((group) => group.work.length > 0);
  const segmentViewProps = {
    chatId,
    agentKind,
    liveToolOutput,
    isLastBotMessage,
    onSuggestionSelect,
    mentions,
  };
  // Per-segment booleans instead of the active ids: when the active segment
  // changes, only the segments whose flag flipped lose their memo bailout.
  const renderSegment = (segment: MessageSegment) => (
    <SegmentView
      key={segment.id}
      segment={segment}
      isActiveThinking={segment.id === activeThinkingId}
      isActiveText={segment.id === activeTextId}
      {...segmentViewProps}
    />
  );

  return (
    <AgentToolsContext value={agentTools}>
      <div>
        {[
          ...(rollUpTrace
            ? traceGroups.flatMap((group) => [
                group.steering && renderSegment(group.steering),
                group.work.length > 0 && (
                  // durationMs covers the whole turn, so only the first rollup shows it.
                  <WorkedRollup
                    key={`rollup-${group.steering?.id ?? 'trace'}`}
                    durationMs={group === durationGroup ? durationMs : null}
                    onExpand={requestFullRender}
                  >
                    {awaitingFullRender ? (
                      <TraceLoadState
                        failed={fullRender.isError}
                        onRetry={() => void fullRender.refetch()}
                      />
                    ) : (
                      group.work.map(renderSegment)
                    )}
                  </WorkedRollup>
                ),
                ...group.renderUi.map(renderSegment),
              ])
            : traceSegments.map(renderSegment)),
          ...tailSegments.map(renderSegment),
        ]}
      </div>
    </AgentToolsContext>
  );
});
