// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useVideoUploads } from '@/hooks/useVideoUploads';
import { instanceService } from '@/services/instanceService';
import { useMachineStore } from '@/store/machineStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { videoUploadState } from '@/utils/videoUpload';

const { post } = vi.hoisted(() => ({ post: vi.fn() }));

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getMachineClient: () => ({
    post,
    putBlob: vi.fn().mockResolvedValue({ complete: true }),
    delete: vi.fn().mockResolvedValue(null),
  }),
}));

let queryClient: QueryClient;

const instance = (maxVideoSize: number) => ({
  instance_id: 'i1',
  capabilities: ['video_attachments'],
  max_video_size: maxVideoSize,
});
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  post.mockReset().mockResolvedValue({ upload_id: 'up1.mp4', chunk_size: 1024 });
});

afterEach(() => {
  vi.restoreAllMocks();
  useMachineStore.setState({ machines: [], connections: {} });
});

it('uploads with cached limits after a failed refetch', async () => {
  const queryKey = queryKeys.machine.instance(LOCAL_MACHINE_ID);
  queryClient.setQueryData(queryKey, instance(1024));
  vi.spyOn(instanceService, 'getInstance').mockRejectedValue(new Error('offline'));
  const file = new File(['video'], 'clip.mp4', { type: 'video/mp4' });
  const { result, rerender } = renderHook(({ files }) => useVideoUploads(files, LOCAL_MACHINE_ID), {
    wrapper,
    initialProps: { files: [] as File[] },
  });
  await act(() => queryClient.refetchQueries({ queryKey }));
  expect(queryClient.getQueryState(queryKey)?.status).toBe('error');

  rerender({ files: [file] });

  await waitFor(() => expect(result.current).toBe(true));
  expect(post).toHaveBeenCalledTimes(1);
});

it('fails a video that is too large for the newly selected machine without uploading it', async () => {
  useMachineStore.setState({
    machines: [{ id: 'vps', name: 'VPS', url: 'https://vps.test', pairing: null }],
    connections: { vps: { status: 'online' } },
  });
  queryClient.setQueryData(queryKeys.machine.instance(LOCAL_MACHINE_ID), instance(4096));
  queryClient.setQueryData(queryKeys.machine.instance('vps'), instance(1024));
  const files = [new File(['v'.repeat(2048)], 'clip.mp4', { type: 'video/mp4' })];
  const { result, rerender } = renderHook(({ machineId }) => useVideoUploads(files, machineId), {
    wrapper,
    initialProps: { machineId: LOCAL_MACHINE_ID as string },
  });
  await waitFor(() => expect(result.current).toBe(true));

  rerender({ machineId: 'vps' });

  expect(result.current).toBe(false);
  expect(videoUploadState(files[0])).toEqual({
    status: 'rejected',
    error: 'File "clip.mp4" exceeds 1.0 KB limit',
  });
  expect(post).toHaveBeenCalledTimes(1);
});

it('waits for a machine that has not answered instead of rejecting the video', async () => {
  const getInstance = vi
    .spyOn(instanceService, 'getInstance')
    .mockRejectedValueOnce(new Error('timed out'))
    .mockResolvedValue(instance(1024) as never);
  const files = [new File(['video'], 'clip.mp4', { type: 'video/mp4' })];
  const { result } = renderHook(() => useVideoUploads(files, LOCAL_MACHINE_ID), { wrapper });
  const queryKey = queryKeys.machine.instance(LOCAL_MACHINE_ID);
  await waitFor(() => expect(queryClient.getQueryState(queryKey)?.status).toBe('error'));
  expect(videoUploadState(files[0])).toBeUndefined();
  expect(result.current).toBe(false);

  await act(() => queryClient.refetchQueries({ queryKey }));
  await waitFor(() => expect(result.current).toBe(true));
  expect(getInstance).toHaveBeenCalledTimes(2);
});
