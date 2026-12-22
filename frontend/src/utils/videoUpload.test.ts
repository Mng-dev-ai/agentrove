// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMachineStore } from '@/store/machineStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import {
  appendFiles,
  discardVideoUpload,
  retryVideoUpload,
  startVideoUpload,
  videoUploadState,
} from './videoUpload';

const CHUNK_SIZE = 4;
const CONTENT = '0123456789';

interface SentRequest {
  method: string;
  url: string;
  body: BodyInit | null | undefined;
}

let requests: SentRequest[];
let putResponses: (() => Promise<Response>)[];
let createdCount: number;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const networkError = () => Promise.reject(new TypeError('Failed to fetch'));
const video = () => new File([CONTENT], 'clip.mp4', { type: 'video/mp4' });
const puts = () => requests.filter(({ method }) => method === 'PUT');
const query = ({ url }: SentRequest) => new URL(url).search;
const readText = (blob: Blob) =>
  new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsText(blob);
  });
const settle = () => vi.advanceTimersByTimeAsync(5000);

beforeEach(() => {
  vi.useFakeTimers();
  requests = [];
  putResponses = [];
  createdCount = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const method = init.method ?? 'GET';
    requests.push({ method, url, body: init.body });
    if (method === 'POST') {
      createdCount += 1;
      return json({ upload_id: `up${createdCount}.mp4`, chunk_size: CHUNK_SIZE }, 201);
    }
    if (method === 'PUT') {
      const respond = putResponses.shift();
      return respond ? respond() : json({ complete: false });
    }
    return new Response(null, { status: 204 });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useMachineStore.setState({ machines: [], connections: {} });
});

describe('video upload', () => {
  it('sends a file of 2.5 chunks as three requests in order', async () => {
    const file = video();
    startVideoUpload(file, LOCAL_MACHINE_ID);
    await settle();
    vi.useRealTimers();

    expect(puts().map(query)).toEqual([
      '?offset=0&size=10',
      '?offset=4&size=10',
      '?offset=8&size=10',
    ]);
    expect(await Promise.all(puts().map(({ body }) => readText(body as Blob)))).toEqual([
      '0123',
      '4567',
      '89',
    ]);
    expect(videoUploadState(file)).toEqual({ status: 'complete', uploadId: 'up1.mp4' });
  });

  it('repeats a failed chunk, continues there on Retry, and starts new after a 404', async () => {
    const file = video();
    const stored = async () => json({ complete: false });
    putResponses = [
      stored,
      networkError,
      stored,
      networkError,
      async () => json({ detail: 'Bad gateway' }, 502),
      networkError,
      async () => json({ detail: 'Video upload not found' }, 404),
    ];
    startVideoUpload(file, LOCAL_MACHINE_ID);
    await settle();
    expect(puts().map(query)).toEqual([
      '?offset=0&size=10',
      ...Array(2).fill('?offset=4&size=10'),
      ...Array(3).fill('?offset=8&size=10'),
    ]);
    expect(videoUploadState(file)?.status).toBe('failed');

    retryVideoUpload(file);
    await settle();
    expect(query(puts()[6])).toBe('?offset=8&size=10');
    expect(createdCount).toBe(1);
    expect(videoUploadState(file)).toEqual({ status: 'failed', error: 'Video upload not found' });

    retryVideoUpload(file);
    await settle();
    expect(query(puts()[7])).toBe('?offset=0&size=10');
    expect(videoUploadState(file)).toEqual({ status: 'complete', uploadId: 'up2.mp4' });
  });

  it('stops sending and deletes the upload when it is discarded', async () => {
    const file = video();
    let finishChunk!: (response: Response) => void;
    putResponses = [() => new Promise((resolve) => (finishChunk = resolve))];
    startVideoUpload(file, LOCAL_MACHINE_ID);
    await vi.advanceTimersByTimeAsync(0);

    discardVideoUpload(file);
    finishChunk(json({ complete: false }));
    await settle();

    expect(puts()).toHaveLength(1);
    expect(requests.at(-1)).toMatchObject({
      method: 'DELETE',
      url: expect.stringMatching(/\/attachments\/uploads\/up1\.mp4$/),
    });
    expect(videoUploadState(file)).toBeUndefined();
  });

  it('discards the upload and starts again when the machine changes', async () => {
    useMachineStore.setState({
      machines: [{ id: 'vps', name: 'VPS', url: 'https://vps.test', pairing: null }],
      connections: { vps: { status: 'online' } },
    });
    const file = video();
    startVideoUpload(file, LOCAL_MACHINE_ID);
    await settle();
    startVideoUpload(file, 'vps');
    await settle();

    const local = requests.filter(({ url }) => !url.startsWith('https://vps.test/'));
    expect(local.at(-1)).toMatchObject({
      method: 'DELETE',
      url: expect.stringMatching(/up1\.mp4$/),
    });
    const remotePuts = puts().filter(({ url }) => url.startsWith('https://vps.test/'));
    expect(remotePuts).toHaveLength(3);
    expect(remotePuts[0].url).toContain('/uploads/up2.mp4?offset=0');
    expect(videoUploadState(file)).toEqual({ status: 'complete', uploadId: 'up2.mp4' });
  });
});

describe('appendFiles', () => {
  it('sends images as files and uploaded videos by id, and refuses an unfinished video', async () => {
    const [image, clip] = [new File(['i'], 'shot.png', { type: 'image/png' }), video()];
    expect(() => appendFiles(new FormData(), [clip])).toThrow(
      'Wait for the video to finish uploading.',
    );

    startVideoUpload(clip, LOCAL_MACHINE_ID);
    await settle();
    const formData = new FormData();
    appendFiles(formData, [image, clip]);

    expect(formData.getAll('attached_files')).toEqual([image]);
    expect(formData.getAll('attached_uploads')).toEqual([
      JSON.stringify([{ upload_id: 'up1.mp4', filename: 'clip.mp4' }]),
    ]);
  });
});
