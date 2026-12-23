// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient, resolveChatClient } from '@/lib/api';
import { VideoAttachment } from './VideoAttachment';

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  resolveChatClient: vi.fn(),
}));

const MINUTE_MS = 60_000;
const SERVER_VIDEO = {
  id: 'v1',
  message_id: 'm1',
  file_url: '/api/v1/attachments/v1/preview',
  file_type: 'video' as const,
  created_at: '2026-01-01T00:00:00Z',
};
const post = vi.fn();

const player = () => screen.getByLabelText<HTMLVideoElement>('clip.mp4');

function loadMetadata(videoWidth: number) {
  Object.defineProperty(player(), 'videoWidth', { configurable: true, value: videoWidth });
  fireEvent.loadedMetadata(player());
}

async function failPlayback() {
  Object.defineProperty(player(), 'error', {
    configurable: true,
    value: { code: 4, MEDIA_ERR_NETWORK: 2 },
  });
  await act(async () => {
    fireEvent.error(player());
  });
}

beforeEach(async () => {
  vi.useFakeTimers();
  let signed = 0;
  post.mockReset().mockImplementation(async () => {
    signed += 1;
    return { url: `/api/v1/media/v1?token=${signed}` };
  });
  vi.mocked(resolveChatClient).mockReturnValue({
    post,
    getBaseUrl: () => 'https://vps.test/api/v1',
  } as unknown as ReturnType<typeof resolveChatClient>);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  await act(async () => {
    render(<VideoAttachment source={SERVER_VIDEO} filename="clip.mp4" chatId="c1" />);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('VideoAttachment', () => {
  it('signs a new URL once per URL lifetime and resumes at the same position', async () => {
    expect(player().src).toBe('https://vps.test/api/v1/media/v1?token=1');
    loadMetadata(640);
    player().currentTime = 42;
    vi.spyOn(player(), 'paused', 'get').mockReturnValue(false);

    await failPlayback();
    expect(player().src).toBe('https://vps.test/api/v1/media/v1?token=2');
    player().currentTime = 0;
    loadMetadata(640);
    expect(player().currentTime).toBe(42);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(11 * MINUTE_MS);
    await failPlayback();
    expect(player().src).toBe('https://vps.test/api/v1/media/v1?token=3');

    await failPlayback();
    expect(post).toHaveBeenCalledTimes(3);
    expect(screen.getByText("This browser can't play this video")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
  });

  it('says so when the browser decodes no picture', () => {
    loadMetadata(0);
    expect(screen.getByText("This browser can't play this video")).toBeTruthy();
  });

  it('offers a retry when the URL request gets no answer', async () => {
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) => {
          init.signal!.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
        }),
    );
    vi.mocked(resolveChatClient).mockReturnValue(apiClient);
    cleanup();
    render(<VideoAttachment source={SERVER_VIDEO} filename="clip.mp4" chatId="c1" />);

    await act(() => vi.advanceTimersByTimeAsync(19_999));
    expect(screen.queryByRole('alert')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));

    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the video");
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});
