import { describe, it, expect } from 'vitest';
import { anchorTriggered, headAnchorId } from './useChatScroll';

describe('headAnchorId', () => {
  it('holds nothing while the head is unchanged, however the tail grows', () => {
    expect(headAnchorId(['u1', 'a1'], ['u1', 'a1'], 0, false)).toBeNull();
    expect(headAnchorId(['u1', 'a1'], ['u1', 'a1', 'u2', 'a2'], 1, false)).toBeNull();
  });

  it('holds the first visible message when an older page lands, even after stream flushes re-rendered the list', () => {
    const rendered = ['u1', 'a1', 'u2', 'a2'];
    expect(headAnchorId(rendered, rendered, 0, false)).toBeNull();
    expect(headAnchorId(rendered, ['u0', 'a0', ...rendered], 0, false)).toBe('u1');
    expect(headAnchorId(rendered, ['u0', 'a0', ...rendered], 2, false)).toBe('u2');
  });

  it('holds the next surviving message when a refetch drops the one at the top of the viewport', () => {
    expect(headAnchorId(['u1', 'a1', 'u2', 'a2'], ['u2', 'a2', 'u3'], 1, false)).toBe('u2');
  });

  it('holds nothing when no rendered message survives or none is in view', () => {
    expect(headAnchorId(['u1', 'a1'], ['x1', 'x2'], 0, false)).toBeNull();
    expect(headAnchorId(['u1', 'a1'], ['u0', 'u1', 'a1'], -1, false)).toBeNull();
    expect(headAnchorId([], ['u1'], -1, false)).toBeNull();
  });
});

describe('anchorTriggered', () => {
  const inputs = (streamingTurnIds: string[]) => ({
    headId: 'u1',
    confirmed: true,
    replyStreams: false,
    streamingTurnIds: new Set(streamingTurnIds),
  });

  it('holds the reader when a live turn ends in the same commit another starts', () => {
    expect(anchorTriggered(inputs(['a', 'b']), inputs(['b', 'c']))).toBe(true);
  });

  it('holds nothing when live turns only start', () => {
    expect(anchorTriggered(inputs(['a']), inputs(['a', 'c']))).toBe(false);
  });
});
