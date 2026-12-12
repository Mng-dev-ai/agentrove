// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { Tree } from './Tree';

describe('Tree', () => {
  it('keeps the header, and its exit control, above the empty placeholder', () => {
    render(
      <Tree
        files={[]}
        selectedFile={null}
        onFileSelect={vi.fn()}
        header={<button type="button">Back to chat files</button>}
      />,
    );
    expect(screen.getByRole('button', { name: 'Back to chat files' })).toBeTruthy();
    expect(screen.getByText('No files yet')).toBeTruthy();
  });
});
