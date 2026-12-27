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
