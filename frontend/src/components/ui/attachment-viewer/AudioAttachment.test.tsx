// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveChatClient } from '@/lib/api';
import { AudioAttachment } from './AudioAttachment';

vi.mock('@/lib/api', () => ({ resolveChatClient: vi.fn() }));

const createObjectURL = vi.fn<(blob: Blob) => string>(() => 'blob:audio');
const getBlob = vi.fn();

function renderServerAudio() {
  render(
    <AudioAttachment
      source="/api/v1/attachments/a1/preview"
      filename="voice.mp3"
      chatId="remote-chat"
    />,
  );
}

describe('AudioAttachment', () => {
  beforeEach(() => {
    createObjectURL.mockClear();
    getBlob.mockReset();
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL: vi.fn() }),
    );
    vi.mocked(resolveChatClient).mockImplementation(
      (chatId) =>
        ({ getBlob: chatId === 'remote-chat' ? getBlob : vi.fn() }) as unknown as ReturnType<
          typeof resolveChatClient
        >,
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads a server attachment once, on Play, through its chat's client", async () => {
    getBlob.mockResolvedValue(new Blob(['mp3'], { type: 'audio/mpeg' }));
    renderServerAudio();
    expect(getBlob).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Play voice.mp3' }));

    const player = await screen.findByLabelText<HTMLAudioElement>('voice.mp3');
    expect(player.tagName).toBe('AUDIO');
    expect(player.src).toBe('blob:audio');
    expect(getBlob).toHaveBeenCalledTimes(1);
    expect(getBlob.mock.calls[0][0]).toBe('/attachments/a1/preview');
  });

  it('plays a blob the server labelled application/octet-stream as audio/mpeg', async () => {
    getBlob.mockResolvedValue(new Blob(['mp3'], { type: 'application/octet-stream' }));
    renderServerAudio();
    fireEvent.click(screen.getByRole('button', { name: 'Play voice.mp3' }));

    await screen.findByLabelText('voice.mp3');
    expect(createObjectURL.mock.calls.map(([blob]) => blob.type)).toEqual(['audio/mpeg']);
  });

  it('drops autoplay once the player has started', async () => {
    getBlob.mockResolvedValue(new Blob(['mp3'], { type: 'audio/mpeg' }));
    renderServerAudio();
    fireEvent.click(screen.getByRole('button', { name: 'Play voice.mp3' }));

    const player = await screen.findByLabelText('voice.mp3');
    expect(player.hasAttribute('autoplay')).toBe(true);
    fireEvent.play(player);
    expect(player.hasAttribute('autoplay')).toBe(false);
  });
});
