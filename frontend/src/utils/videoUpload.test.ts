// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelService } from '@/services/channelService';
import { chatService } from '@/services/chatService';
import { queueService } from '@/services/queueService';
import { useMachineStore } from '@/store/machineStore';
import type { ChatRequest } from '@/types/chat.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import {
  appendFiles,
  discardVideoUpload,
  expireMissingVideos,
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
let storedUploads: Set<string>;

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
  storedUploads = new Set();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const method = init.method ?? 'GET';
    requests.push({ method, url, body: init.body });
    if (method === 'POST' && init.body instanceof FormData) {
      const [{ upload_id }] = JSON.parse(String(init.body.get('attached_uploads')));
      if (storedUploads.has(upload_id)) return json({ message_id: 'm1' });
      const message = 'Video upload not found. Attach the video again.';
      return json({ message, error_code: 'STORAGE_FILE_NOT_FOUND' }, 404);
    }
    if (method === 'POST') {
      createdCount += 1;
      storedUploads.add(`up${createdCount}.mp4`);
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

describe('a send with a video the server has deleted', () => {
  const CHAT_ID = '00000000-0000-4000-8000-000000000001';
  const chatRequest = (files: File[]) =>
    ({ prompt: 'hi', chat_id: CHAT_ID, model_id: 'm', attached_files: files }) as ChatRequest;

  it.each<[string, (files: File[]) => Promise<unknown>]>([
    ['chat message', (files) => chatService.createCompletion(chatRequest(files))],
    ['background turn', (files) => chatService.startCompletion(chatRequest(files))],
    ['queued chat message', (files) => queueService.queueMessage(CHAT_ID, 'hi', 'm', { files })],
    ['channel message', (files) => channelService.postMessage(CHAT_ID, 'hi', files)],
    ['queued channel message', (files) => channelService.queueMessage(CHAT_ID, 'hi', files)],
  ])('marks the upload of a %s failed, and Retry makes it sendable', async (_name, send) => {
    const file = video();
    startVideoUpload(file, LOCAL_MACHINE_ID);
    await settle();
    storedUploads.clear();

    await expect(send([file])).rejects.toThrow('Video upload not found');
    expect(videoUploadState(file)).toEqual({ status: 'failed', error: 'Video upload expired' });

    retryVideoUpload(file);
    await settle();
    expect(videoUploadState(file)).toEqual({ status: 'complete', uploadId: 'up2.mp4' });
    await expect(send([file])).resolves.toBeTruthy();
  });

  it.each([
    { status: 404, code: 'CHAT_NOT_FOUND' },
    { status: 400, code: 'STORAGE_FILE_NOT_FOUND' },
  ])('keeps the upload when the send fails with $status $code', async (response) => {
    const file = video();
    startVideoUpload(file, LOCAL_MACHINE_ID);
    await settle();
    const error = Object.assign(new Error('Send failed'), response);

    await expect(expireMissingVideos([file], Promise.reject(error))).rejects.toBe(error);
    expect(videoUploadState(file)).toEqual({ status: 'complete', uploadId: 'up1.mp4' });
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
