// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { resolveChatClient } from '@/lib/api';
import type { MessageAttachment } from '@/types/chat.types';
import { getCopiedAttachments, rememberCopiedAttachments } from './copiedAttachments';

vi.mock('@/lib/api', () => ({ resolveChatClient: vi.fn() }));

const attachment = (id: string, file_type: 'image' | 'video'): MessageAttachment => ({
  id,
  message_id: 'm1',
  file_url: `/api/v1/attachments/${id}/preview`,
  file_type,
  filename: id,
  created_at: '2026-01-01T00:00:00Z',
});

it('downloads the image of a copied message but not its video', async () => {
  const getBlob = vi.fn().mockResolvedValue(new Blob(['x']));
  vi.mocked(resolveChatClient).mockReturnValue({ getBlob } as unknown as ReturnType<
    typeof resolveChatClient
  >);
  rememberCopiedAttachments(
    'look',
    [attachment('clip.mp4', 'video'), attachment('shot.png', 'image')],
    'c1',
  );

  const files = await getCopiedAttachments('look');
  expect(files?.map((file) => file.name)).toEqual(['shot.png']);
  expect(getBlob).toHaveBeenCalledTimes(1);
});
