import { memo, useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { Button } from '@/components/ui/primitives/Button/Button';
import { Input } from '@/components/ui/primitives/Input/Input';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useUIStore } from '@/store/uiStore';
import { isImeComposing } from '@/utils/keyboard';
import { findTextMatches } from './findTextMatches';
import styles from './FindInChat.module.scss';

// Registry names referenced by the ::highlight() rules in FindInChat.module.scss
const HIGHLIGHT_ALL = 'find-in-chat';
const HIGHLIGHT_CURRENT = 'find-in-chat-current';

// Bubbling event dispatched from a match before jumping to it — collapsible blocks
// (ThinkingBlock) listen on their root and expand so the match is actually visible
export const FIND_REVEAL_EVENT = 'find-in-chat:reveal';

const RESCAN_THROTTLE_MS = 250;

// Inline formatting and unclassed (syntax token) spans don't break a match: text inside
// them belongs to the nearest other ancestor.
const INLINE_TAGS = new Set(['A', 'B', 'CODE', 'DEL', 'EM', 'I', 'KBD', 'S', 'SPAN', 'STRONG']);

function textBlock(node: Text): Element | null {
  let el = node.parentElement;
  while (el && INLINE_TAGS.has(el.tagName) && !(el.tagName === 'SPAN' && el.className)) {
    el = el.parentElement;
  }
  return el;
}

function pushMatches(nodes: Text[], needle: string, ranges: Range[]) {
  const texts = nodes.map((node) => node.data.toLowerCase());
  for (const match of findTextMatches(texts, needle)) {
    const range = new Range();
    range.setStart(nodes[match.startNode], match.startOffset);
    range.setEnd(nodes[match.endNode], match.endOffset);
    // display:none content has no boxes and can't be revealed by a jump — skip
    // it; CSS-clipped collapsibles keep boxes and expand via FIND_REVEAL_EVENT
    if (range.getClientRects().length > 0) ranges.push(range);
  }
}

function isEmbeddedEditor(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  // [data-terminal-search] is the terminal's own find bar — a ⌘F retype there
  // must re-select that bar's input, not open this one
  return !!target.closest('.monaco-editor, .xterm, [data-terminal-search]');
}

interface FindInChatProps {
  scrollerRef: RefObject<HTMLDivElement | null>;
}

// ⌘F over rendered messages via CSS Custom Highlight (avoids <mark> in React-owned DOM).
export const FindInChat = memo(function FindInChat({ scrollerRef }: FindInChatProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [matchCount, setMatchCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [domVersion, setDomVersion] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const rangesRef = useRef<Range[]>([]);
  const activeIndexRef = useRef(0);
  const prevQueryRef = useRef('');
  // Debounced so the TreeWalker pass doesn't run on every keystroke
  const debouncedQuery = useDebouncedValue(query, 150);

  const setActiveMatch = useCallback(
    (index: number, scroll: boolean) => {
      activeIndexRef.current = index;
      setActiveIndex(index);
      CSS.highlights.delete(HIGHLIGHT_CURRENT);
      const range = rangesRef.current[index];
      if (!range) return;
      const current = new Highlight(range);
      // Wins over the all-matches highlight covering the same range
      current.priority = 1;
      CSS.highlights.set(HIGHLIGHT_CURRENT, current);
      if (!scroll) return;
      range.startContainer.parentElement?.dispatchEvent(
        new CustomEvent(FIND_REVEAL_EVENT, { bubbles: true }),
      );
      // Scroll a frame later so a reveal-triggered expansion has committed to the DOM
      requestAnimationFrame(() => {
        const scroller = scrollerRef.current;
        if (!scroller) return;
        // Nested scrollables (thinking traces cap their height and scroll internally)
        // must be scrolled first so the range's rect is valid in the outer scroller
        let ancestor = range.startContainer.parentElement;
        while (ancestor && ancestor !== scroller) {
          // overflow-y check, not scrollHeight: overflow-hidden clip containers
          // (e.g. a thinking body mid-expand-transition) must not be scrolled
          if (ancestor.scrollHeight > ancestor.clientHeight) {
            const overflowY = getComputedStyle(ancestor).overflowY;
            if (overflowY === 'auto' || overflowY === 'scroll') {
              const rect = range.getBoundingClientRect();
              const ancestorRect = ancestor.getBoundingClientRect();
              ancestor.scrollTop += rect.top - ancestorRect.top - ancestor.clientHeight / 2;
            }
          }
          ancestor = ancestor.parentElement;
        }
        const rect = range.getBoundingClientRect();
        const scrollerRect = scroller.getBoundingClientRect();
        // Already fully visible — jumping would re-center needlessly while typing
        if (rect.top >= scrollerRect.top && rect.bottom <= scrollerRect.bottom) return;
        const top = rect.top - scrollerRect.top + scroller.scrollTop - scroller.clientHeight / 2;
        scroller.scrollTo({ top, behavior: 'smooth' });
      });
    },
    [scrollerRef],
  );

  useMountEffect(() => {
    // Plain ⌘F only — shifted chords stay free for global shortcuts; Monaco/xterm keep their own find
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.code !== 'KeyF') return;
      if (isEmbeddedEditor(e.target)) return;
      if (useUIStore.getState().commandMenuOpen) return;
      e.preventDefault();
      setOpen(true);
      // Already open: re-select the query for immediate retyping
      inputRef.current?.select();
    };
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  });

  useEffect(() => {
    // Focus after the open commit — the input isn't in the DOM before it
    if (open) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [open]);

  useEffect(() => {
    // Streaming, pagination, collapsing traces and progressive code highlighting all
    // replace text nodes, which leaves ranges detached or collapsed: rescan on DOM changes
    const scroller = scrollerRef.current;
    if (!open || !debouncedQuery || !scroller) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observer = new MutationObserver(() => {
      timer ??= setTimeout(() => {
        timer = undefined;
        setDomVersion((version) => version + 1);
      }, RESCAN_THROTTLE_MS);
    });
    observer.observe(scroller, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [open, debouncedQuery, scrollerRef]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    const active = rangesRef.current[activeIndexRef.current];
    rangesRef.current = [];
    const needle = debouncedQuery.toLowerCase();
    if (open && needle && scroller) {
      const ranges: Range[] = [];
      for (const el of scroller.querySelectorAll('[data-message-id]')) {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let run: Text[] = [];
        let runBlock: Element | null = null;
        let excluded = false;
        let node: Text | null;
        while ((node = walker.nextNode() as Text | null)) {
          const block = textBlock(node);
          if (block !== runBlock) {
            pushMatches(run, needle, ranges);
            run = [];
            runBlock = block;
            // Preview snippets duplicate content matched elsewhere and unmount on
            // expand, which would leave dead ranges behind; a streaming reply's
            // reserved trailer is laid out but not shown
            excluded = !!block?.closest('[data-find-exclude]');
          }
          if (!excluded) run.push(node);
        }
        pushMatches(run, needle, ranges);
      }
      rangesRef.current = ranges;
    }
    const ranges = rangesRef.current;
    setMatchCount(ranges.length);
    if (ranges.length > 0) {
      CSS.highlights.set(HIGHLIGHT_ALL, new Highlight(...ranges));
    } else {
      CSS.highlights.delete(HIGHLIGHT_ALL);
    }
    // Jump to the first match on a new query; hold position on rescans
    const queryChanged = prevQueryRef.current !== debouncedQuery;
    prevQueryRef.current = debouncedQuery;
    let index = queryChanged
      ? 0
      : ranges.findIndex(
          (range) =>
            range.startContainer === active?.startContainer &&
            range.startOffset === active.startOffset,
        );
    if (index === -1) index = Math.min(activeIndexRef.current, Math.max(0, ranges.length - 1));
    setActiveMatch(index, queryChanged);
    return () => {
      CSS.highlights.delete(HIGHLIGHT_ALL);
      CSS.highlights.delete(HIGHLIGHT_CURRENT);
    };
  }, [open, debouncedQuery, domVersion, scrollerRef, setActiveMatch]);

  const goToNext = useCallback(() => {
    const count = rangesRef.current.length;
    if (count > 0) setActiveMatch((activeIndexRef.current + 1) % count, true);
  }, [setActiveMatch]);

  const goToPrev = useCallback(() => {
    const count = rangesRef.current.length;
    if (count > 0) setActiveMatch((activeIndexRef.current - 1 + count) % count, true);
  }, [setActiveMatch]);

  const handleInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (isImeComposing(e)) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) {
          goToPrev();
        } else {
          goToNext();
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
      }
    },
    [goToNext, goToPrev],
  );

  if (!open) return null;

  return (
    <div role="search" className={styles['find-in-chat']}>
      <Search className={styles['search-icon']} />
      <Input
        ref={inputRef}
        variant="unstyled"
        type="text"
        role="searchbox"
        aria-label="Find in chat"
        placeholder="Find in chat"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={handleInputKeyDown}
        className={styles['find-input']}
      />
      {debouncedQuery && (
        <span aria-live="polite" className={styles.count}>
          {matchCount > 0 ? `${activeIndex + 1}/${matchCount}` : '0/0'}
        </span>
      )}
      <Button
        variant="unstyled"
        onClick={goToPrev}
        disabled={matchCount === 0}
        aria-label="Previous match"
        className={styles['nav-button']}
      >
        <ChevronUp className={styles['nav-icon']} />
      </Button>
      <Button
        variant="unstyled"
        onClick={goToNext}
        disabled={matchCount === 0}
        aria-label="Next match"
        className={styles['nav-button']}
      >
        <ChevronDown className={styles['nav-icon']} />
      </Button>
      <Button
        variant="unstyled"
        onClick={() => setOpen(false)}
        aria-label="Close find"
        className={styles['nav-button']}
      >
        <X className={styles['nav-icon']} />
      </Button>
    </div>
  );
});
