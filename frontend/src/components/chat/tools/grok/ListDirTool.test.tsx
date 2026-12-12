// @vitest-environment jsdom

import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ListDirTool } from './ListDirTool';

describe('ListDirTool', () => {
  it('renders the listing of an object Content from stored history', () => {
    const { container } = render(
      <ListDirTool
        tool={{
          id: 'list-1',
          name: 'list_dir',
          title: 'List `.`',
          status: 'completed',
          input: { target_directory: '.' },
          result: {
            type: 'ListDir',
            Content: {
              content: '- /workspace/\n  - notes.txt',
              absolute_root_path: '/workspace/.',
            },
          },
          children: [],
        }}
      />,
    );
    for (const toggle of container.querySelectorAll('[aria-expanded="false"]')) {
      fireEvent.click(toggle);
    }

    expect(container.textContent).toContain('notes.txt');
  });
});
