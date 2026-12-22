// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FilePreviewList } from './FilePreviewList';

describe('FilePreviewList', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, {
        createObjectURL: () => 'blob:audio',
        revokeObjectURL: vi.fn(),
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows an MP3 as a playable chip that can be removed', () => {
    const onRemoveFile = vi.fn();
    render(
      <FilePreviewList
        files={[
          new File(['pdf'], 'notes.pdf', { type: 'application/pdf' }),
          new File(['mp3'], 'voice.mp3', { type: 'audio/mpeg' }),
        ]}
        previewUrls={['', '']}
        onRemoveFile={onRemoveFile}
      />,
    );

    expect(screen.getByLabelText<HTMLAudioElement>('voice.mp3').src).toBe('blob:audio');
    fireEvent.click(screen.getByRole('button', { name: 'Remove voice.mp3' }));
    expect(onRemoveFile).toHaveBeenCalledWith(1);
  });
});
