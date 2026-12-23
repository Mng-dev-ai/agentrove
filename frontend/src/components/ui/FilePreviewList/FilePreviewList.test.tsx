// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useVideoUploads } from '@/hooks/useVideoUploads';
import { instanceService } from '@/services/instanceService';
import { useMachineStore } from '@/store/machineStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { FilePreviewList } from './FilePreviewList';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getMachineClient: (machineId: string) => ({
    post: (endpoint: string) => post(machineId, endpoint),
    putBlob: () => new Promise(() => {}),
    delete: () => Promise.resolve(null),
  }),
}));

const instance = (capabilities: string[]) => ({
  instance_id: 'i',
  capabilities,
  max_video_size: 1024,
});
const VIDEO = instance(['video_attachments']);

function Composer({ machineId, files }: { machineId: string; files: File[] }) {
  useVideoUploads(files, machineId);
  return (
    <FilePreviewList
      machineId={machineId}
      files={files}
      previewUrls={['']}
      onRemoveFile={() => {}}
    />
  );
}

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
        machineId="local"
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

  describe('of a video after a switch to a machine whose limits are unknown', () => {
    let client: QueryClient;
    const files = () => [new File(['video'], 'clip.mp4', { type: 'video/mp4' })];
    const page = (machineId: string, attached: File[]) => (
      <QueryClientProvider client={client}>
        <Composer machineId={machineId} files={attached} />
      </QueryClientProvider>
    );

    beforeEach(() => {
      client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      post.mockReset().mockResolvedValue({ upload_id: 'up1.mp4', chunk_size: 1024 });
      useMachineStore.setState({
        machines: [{ id: 'b', name: 'B', url: 'https://b.test', pairing: null }],
        connections: { b: { status: 'online' } },
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      useMachineStore.setState({ machines: [], connections: {} });
    });

    it('offers to reach that machine again and then uploads to it', async () => {
      client.setQueryData(queryKeys.machine.instance(LOCAL_MACHINE_ID), VIDEO);
      const getInstance = vi
        .spyOn(instanceService, 'getInstance')
        .mockRejectedValueOnce(new Error('timed out'))
        .mockResolvedValue(VIDEO as never);
      const attached = files();
      const view = render(page(LOCAL_MACHINE_ID, attached));
      expect(await screen.findByText('0%')).toBeTruthy();

      view.rerender(page('b', attached));
      expect(screen.queryByText('0%')).toBeNull();
      expect(await screen.findByText("Couldn't reach this machine")).toBeTruthy();
      expect(getInstance.mock.calls).toEqual([['b']]);

      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(post).toHaveBeenLastCalledWith('b', '/attachments/uploads'));
      expect(getInstance.mock.calls).toEqual([['b'], ['b']]);
      expect(await screen.findByText('0%')).toBeTruthy();
      expect(screen.queryByText("Couldn't reach this machine")).toBeNull();
    });

    it('reads no limits of its own', async () => {
      client.setQueryData(queryKeys.machine.instance('b'), VIDEO, { updatedAt: 1 });
      const getInstance = vi.spyOn(instanceService, 'getInstance');
      render(
        <QueryClientProvider client={client}>
          <FilePreviewList
            machineId="b"
            files={files()}
            previewUrls={['']}
            onRemoveFile={() => {}}
          />
        </QueryClientProvider>,
      );
      expect(await screen.findByText('clip.mp4')).toBeTruthy();
      expect(getInstance).not.toHaveBeenCalled();
    });

    it('drops the rejection of the previous machine', async () => {
      client.setQueryData(queryKeys.machine.instance(LOCAL_MACHINE_ID), instance([]));
      vi.spyOn(instanceService, 'getInstance').mockReturnValue(new Promise(() => {}));
      const attached = files();
      const view = render(page(LOCAL_MACHINE_ID, attached));
      expect(await screen.findByText("This machine doesn't support videos.")).toBeTruthy();

      view.rerender(page('b', attached));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByText('clip.mp4')).toBeTruthy();
    });
  });
});
