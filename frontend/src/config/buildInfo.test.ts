import { describe, expect, it } from 'vitest';
import { formatBuildStamp } from './buildInfo';

describe('formatBuildStamp', () => {
  it.each([
    { commit: 'eaa5c8c6', dirty: false, shown: 'eaa5c8c6' },
    { commit: 'eaa5c8c6', dirty: true, shown: 'eaa5c8c6-dirty' },
    { commit: 'unknown', dirty: true, shown: 'unknown' },
  ])('shows $shown for commit $commit with dirty $dirty', ({ commit, dirty, shown }) => {
    expect(formatBuildStamp(commit, dirty, '2026-12-22 10:14 UTC')).toBe(
      `Build ${shown} · 2026-12-22 10:14 UTC`,
    );
  });
});
