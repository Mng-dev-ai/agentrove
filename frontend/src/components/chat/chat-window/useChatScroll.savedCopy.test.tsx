// @vitest-environment jsdom
import { fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useChatScroll } from './useChatScroll';

const VIEWPORT_HEIGHT = 100;

interface Row {
  id: string;
  blocks: { key: string; height: number }[];
}

function Transcript({ rows, confirmed }: { rows: Row[]; confirmed: boolean }) {
  const { containerRefCallback } = useChatScroll({
    chatId: 'c1',
    messages: rows,
    confirmed,
    lastReplyStreams: false,
    pendingUserMessageId: null,
    latestUserMessageId: null,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: () => {},
  });
  return (
    <div ref={containerRefCallback} data-testid="scroller">
      <div>
        {rows.map(({ id, blocks }) => (
          <div key={id} data-message-id={id}>
            {blocks.map(({ key, height }) => (
              <p key={key} data-height={height} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

const heightOf = (blocks: Element[]) =>
  blocks.reduce((sum, block) => sum + Number(block.getAttribute('data-height')), 0);

// Stacks the blocks by their data-height, moved up by the scroller's scrollTop
function stackedRect(this: Element): DOMRect {
  const scroller = this.closest('[data-testid="scroller"]');
  if (!scroller || scroller === this) return new DOMRect(0, 0, 0, VIEWPORT_HEIGHT);
  const blocks = Array.from(scroller.querySelectorAll('p'));
  const first = blocks.findIndex((block) => this.contains(block));
  const top = heightOf(blocks.slice(0, first)) - scroller.scrollTop;
  return new DOMRect(0, top, 0, heightOf(blocks.filter((block) => this.contains(block))));
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(stackedRect);
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(VIEWPORT_HEIGHT);
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return heightOf(Array.from(this.querySelectorAll('p')));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { visible: 'kept', serverKey: 'text' },
  { visible: 'replaced', serverKey: 'server text' },
])(
  "keeps the reading position when the server's taller page replaces the copy: element in view $visible",
  ({ serverKey }) => {
    const rows = (key: string, firstHeight: number): Row[] => [
      { id: 'm1', blocks: [{ key: 'tool', height: firstHeight }] },
      { id: 'm2', blocks: [{ key, height: 500 }] },
    ];
    const { getByTestId, rerender } = render(
      <Transcript rows={rows('text', 200)} confirmed={false} />,
    );
    const scroller = getByTestId('scroller');
    for (const top of [600, 320]) {
      scroller.scrollTop = top;
      fireEvent.scroll(scroller);
    }

    rerender(<Transcript rows={rows(serverKey, 260)} confirmed />);
    expect(scroller.scrollTop).toBe(380);
  },
);
