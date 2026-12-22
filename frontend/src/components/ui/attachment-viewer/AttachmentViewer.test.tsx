// @vitest-environment jsdom
import { act, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useLaunchGateStore } from '@/store/launchGateStore';
import type { MessageAttachment } from '@/types/chat.types';
import { AttachmentViewer } from './AttachmentViewer';

const { fetchAttachmentBlob } = vi.hoisted(() => ({ fetchAttachmentBlob: vi.fn() }));

vi.mock('@/utils/file', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/file')>()),
  fetchAttachmentBlob,
}));

afterEach(() => useLaunchGateStore.setState({ settled: true }));

it('downloads an image only once the launch settles, over an unchanged placeholder', () => {
  fetchAttachmentBlob.mockReturnValue(new Promise(() => {}));
  useLaunchGateStore.setState({ settled: false });
  const image = {
    id: 'img',
    file_type: 'image',
    file_url: '/api/v1/attachments/img/preview',
  } as MessageAttachment;
  const { container } = render(<AttachmentViewer attachments={[image]} />);
  const heldMarkup = container.innerHTML;
  expect(fetchAttachmentBlob).not.toHaveBeenCalled();

  act(() => useLaunchGateStore.getState().release());
  expect(fetchAttachmentBlob).toHaveBeenCalledTimes(1);
  expect(container.innerHTML).toBe(heldMarkup);
});
