// @vitest-environment jsdom

import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GrepTool } from './GrepTool';

describe('GrepTool', () => {
  it('decodes a byte-array stdout from stored history', () => {
    const { container } = render(
      <GrepTool
        tool={{
          id: 'grep-1',
          name: 'grep',
          title: 'beta',
          status: 'completed',
          input: { pattern: 'beta' },
          result: { type: 'GrepSearch', stdout: [50, 58, 98, 101, 116, 97], match_count: 1 },
          children: [],
        }}
      />,
    );
    for (const toggle of container.querySelectorAll('[aria-expanded="false"]')) {
      fireEvent.click(toggle);
    }

    expect(container.textContent).toContain('2:beta');
  });
});
