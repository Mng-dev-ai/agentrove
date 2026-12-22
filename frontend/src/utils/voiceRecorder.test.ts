import { Mp3Encoder } from '@breezystack/lamejs';
import { describe, expect, it, vi } from 'vitest';
import { VoiceEncoder } from './voiceRecorder';

const SAMPLE_RATE = 48_000;
const BATCH_SIZE = 2048;

let peak = 0;

class PeakEncoder extends Mp3Encoder {
  constructor(channels: number, sampleRate: number, kbps: number) {
    super(channels, sampleRate, kbps);
    const encodeBuffer = this.encodeBuffer.bind(this);
    this.encodeBuffer = (samples) => {
      peak = samples.reduce((max, sample) => Math.max(max, sample), peak);
      return encodeBuffer(samples);
    };
  }
}

function pushSine(encoder: VoiceEncoder, seconds: number) {
  const samples = Float32Array.from({ length: seconds * SAMPLE_RATE }, (_, index) =>
    Math.sin((2 * Math.PI * 440 * index) / SAMPLE_RATE),
  );
  for (let offset = 0; offset < samples.length; offset += BATCH_SIZE) {
    encoder.push(samples.subarray(offset, offset + BATCH_SIZE));
  }
}

describe('VoiceEncoder', () => {
  it('encodes one second of a sine wave to 64 kbps mono MP3', async () => {
    const encoder = new VoiceEncoder(PeakEncoder, SAMPLE_RATE, vi.fn());
    pushSine(encoder, 1);
    const file = encoder.finish();
    const bytes = new Uint8Array(await file!.arrayBuffer());

    expect(file!.size).toBeGreaterThan(7_500);
    expect(file!.size).toBeLessThan(8_700);
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1] & 0xe0).toBe(0xe0);
    expect(bytes[2] & 0x0c).toBe(0x04);
    expect(bytes[3] & 0xc0).toBe(0xc0);
    expect(peak).toBeGreaterThan(32_000);
  });

  it('ignores samples past the cap and finishes once', () => {
    const onLimit = vi.fn();
    const encoder = new VoiceEncoder(Mp3Encoder, SAMPLE_RATE, onLimit, 1);
    pushSine(encoder, 3);
    expect(onLimit).toHaveBeenCalledTimes(1);
    expect(encoder.seconds).toBe(1);
    expect(encoder.finish()!.size).toBeLessThan(8_700);
  });
});
