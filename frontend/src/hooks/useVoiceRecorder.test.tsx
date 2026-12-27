// @vitest-environment jsdom

import { act, renderHook, screen, render, waitFor } from '@testing-library/react';
import { Toaster, toast } from 'react-hot-toast';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { useVoiceRecorder } from './useVoiceRecorder';

const trackStop = vi.fn();
const track = { stop: trackStop, addEventListener: vi.fn(), readyState: 'live' };
const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
const getUserMedia = vi.fn();
const addModule = vi.fn();
const contextClose = vi.fn();
const createContext = vi.fn();
const wakeLockRelease = vi.fn();
const wakeLock = { release: wakeLockRelease };
const requestWakeLock = vi.fn();
let denyMicrophone: (error: Error) => void;
let port: { onmessage: ((event: { data: Float32Array }) => void) | null };

class FakeAudioContext {
  sampleRate = 48_000;
  state = 'running';
  destination = {};
  audioWorklet = { addModule };
  close = contextClose;
  constructor(...args: unknown[]) {
    createContext(...args);
  }
  resume = () => Promise.resolve();
  createMediaStreamSource = () => ({ connect: vi.fn() });
  addEventListener() {}
}

class FakeWorkletNode {
  port = port;
  connect() {}
}

const namedError = (name: string) => Object.assign(new Error(name), { name });

function renderRecorder() {
  const onRecorded = vi.fn<(file: File) => void>();
  const statuses: string[] = [];
  const hook = renderHook(() => {
    const recorder = useVoiceRecorder(onRecorded);
    statuses.push(recorder.state.status);
    return recorder;
  });
  return { onRecorded, statuses, ...hook };
}

type Recorder = ReturnType<typeof renderRecorder>;

async function startRecording({ result }: Recorder) {
  act(() => result.current.start());
  await waitFor(() => expect(result.current.state.status).toBe('recording'));
  act(() => port.onmessage?.({ data: new Float32Array(48_000) }));
}

async function awaitMicrophone({ result }: Recorder) {
  getUserMedia.mockReturnValue(new Promise((_, reject) => (denyMicrophone = reject)));
  await act(async () => result.current.start());
}

function stubWakeLock() {
  requestWakeLock.mockReset().mockResolvedValue(wakeLock);
  vi.stubGlobal('navigator', {
    mediaDevices: { getUserMedia },
    wakeLock: { request: requestWakeLock },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  track.readyState = 'live';
  port = { onmessage: null };
  getUserMedia.mockReset().mockResolvedValue(stream);
  addModule.mockReset().mockResolvedValue(undefined);
  contextClose.mockResolvedValue(undefined);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
});

afterEach(() => {
  toast.remove();
  vi.unstubAllGlobals();
});

describe('useVoiceRecorder', () => {
  it('attaches one MP3 and stops the track on stop', async () => {
    const recorder = renderRecorder();
    await startRecording(recorder);
    expect(recorder.result.current.state).toEqual({ status: 'recording', seconds: 1 });
    act(() => recorder.result.current.stop());

    expect(recorder.onRecorded).toHaveBeenCalledTimes(1);
    const [file] = recorder.onRecorded.mock.calls[0];
    expect(file.type).toBe('audio/mpeg');
    expect(file.name).toMatch(/^voice-\d{8}-\d{6}\.mp3$/);
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(contextClose).toHaveBeenCalledTimes(1);
    expect(recorder.result.current.state.status).toBe('idle');
  });

  it('attaches nothing and stops the track on cancel', async () => {
    const recorder = renderRecorder();
    await startRecording(recorder);
    act(() => recorder.result.current.cancel());

    expect(recorder.onRecorded).not.toHaveBeenCalled();
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(contextClose).toHaveBeenCalledTimes(1);
    expect(recorder.result.current.state.status).toBe('idle');
  });

  it('never shows recording when the track ended before capture started', async () => {
    track.readyState = 'ended';
    const recorder = renderRecorder();
    act(() => recorder.result.current.start());
    await waitFor(() => expect(contextClose).toHaveBeenCalledTimes(1));

    expect(recorder.result.current.state.status).toBe('idle');
    expect(recorder.statuses).toContain('requesting');
    expect(recorder.statuses).not.toContain('recording');
    expect(recorder.onRecorded).not.toHaveBeenCalled();
  });

  it('creates the AudioContext before asking for the microphone and forces no sample rate', async () => {
    await startRecording(renderRecorder());

    expect(createContext.mock.invocationCallOrder[0]).toBeLessThan(
      getUserMedia.mock.invocationCallOrder[0],
    );
    expect(createContext).toHaveBeenCalledWith();
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
  });

  it('pauses every media element before asking for the microphone', async () => {
    const elements = [document.createElement('audio'), document.createElement('video')];
    const pauses = elements.map((element) =>
      vi.spyOn(element, 'pause').mockImplementation(() => {}),
    );
    document.body.append(...elements);
    onTestFinished(() => elements.forEach((element) => element.remove()));

    await startRecording(renderRecorder());

    for (const pause of pauses) {
      expect(pause).toHaveBeenCalledTimes(1);
      expect(pause.mock.invocationCallOrder[0]).toBeLessThan(
        getUserMedia.mock.invocationCallOrder[0],
      );
    }
  });

  it.each([
    ['unmounting', ({ unmount }: Recorder) => unmount()],
    ['cancelling', ({ result }: Recorder) => act(() => result.current.cancel())],
  ])('stops a stream that arrives after %s', async (_, leave) => {
    let allow!: (value: typeof stream) => void;
    getUserMedia.mockReturnValue(new Promise((resolve) => (allow = resolve)));
    const recorder = renderRecorder();
    act(() => recorder.result.current.start());
    leave(recorder);
    expect(trackStop).not.toHaveBeenCalled();
    await act(async () => allow(stream));

    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(recorder.onRecorded).not.toHaveBeenCalled();
    expect(port.onmessage).toBeNull();
  });

  it.each([
    ['stopping', startRecording, ({ result }: Recorder) => act(async () => result.current.stop())],
    [
      'cancelling',
      startRecording,
      ({ result }: Recorder) => act(async () => result.current.cancel()),
    ],
    ['unmounting', startRecording, async ({ unmount }: Recorder) => unmount()],
    [
      'a microphone rejection',
      awaitMicrophone,
      () => act(async () => denyMicrophone(namedError('NotAllowedError'))),
    ],
  ])('holds one screen wake lock and releases it on %s', async (_, enter, leave) => {
    stubWakeLock();
    const recorder = renderRecorder();
    await enter(recorder);
    expect(wakeLockRelease).not.toHaveBeenCalled();
    await leave(recorder);

    expect(requestWakeLock).toHaveBeenCalledTimes(1);
    expect(requestWakeLock).toHaveBeenCalledWith('screen');
    expect(wakeLockRelease).toHaveBeenCalledTimes(1);
  });

  it('releases a wake lock granted after the recording was cancelled', async () => {
    stubWakeLock();
    let grant!: (value: typeof wakeLock) => void;
    requestWakeLock.mockReturnValue(new Promise((resolve) => (grant = resolve)));
    const recorder = renderRecorder();
    await startRecording(recorder);
    act(() => recorder.result.current.cancel());
    expect(wakeLockRelease).not.toHaveBeenCalled();
    await act(async () => grant(wakeLock));

    expect(wakeLockRelease).toHaveBeenCalledTimes(1);
  });

  it('requests the wake lock again when the page becomes visible, until the recording ends', async () => {
    stubWakeLock();
    const recorder = renderRecorder();
    await startRecording(recorder);
    expect(requestWakeLock).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(requestWakeLock).toHaveBeenCalledTimes(2);

    act(() => recorder.result.current.stop());
    document.dispatchEvent(new Event('visibilitychange'));
    expect(requestWakeLock).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'missing mediaDevices',
      () => vi.stubGlobal('navigator', {}),
      'Recording needs HTTPS or the AgentRove app.',
    ],
    [
      'NotAllowedError',
      () => getUserMedia.mockRejectedValue(namedError('NotAllowedError')),
      'Microphone access is blocked. Allow it for this site in your browser settings.',
    ],
    [
      'NotFoundError',
      () => getUserMedia.mockRejectedValue(namedError('NotFoundError')),
      'No microphone was found.',
    ],
    [
      'a rejected addModule',
      () => addModule.mockRejectedValue(new Error('module failed')),
      "Couldn't start recording: module failed",
    ],
    [
      'an unknown error',
      () => getUserMedia.mockRejectedValue(new Error('device busy')),
      "Couldn't start recording: device busy",
    ],
  ])('recovers from %s', async (_, fail, message) => {
    render(<Toaster />);
    const recorder = renderRecorder();
    fail();
    act(() => recorder.result.current.start());
    expect(await screen.findByText(message)).toBeTruthy();
    expect(recorder.result.current.state.status).toBe('idle');
    expect(contextClose).toHaveBeenCalledTimes(createContext.mock.calls.length);

    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    getUserMedia.mockResolvedValue(stream);
    addModule.mockResolvedValue(undefined);
    await startRecording(recorder);
  });
});
