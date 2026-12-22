const BATCH_SIZE = 2048;

class VoiceRecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.batch = new Float32Array(BATCH_SIZE);
    this.length = 0;
  }

  process(inputs) {
    const samples = inputs[0][0];
    if (!samples) return true;
    let offset = 0;
    while (offset < samples.length) {
      const part = samples.subarray(offset, offset + BATCH_SIZE - this.length);
      this.batch.set(part, this.length);
      this.length += part.length;
      offset += part.length;
      if (this.length === BATCH_SIZE) {
        this.port.postMessage(this.batch, [this.batch.buffer]);
        this.batch = new Float32Array(BATCH_SIZE);
        this.length = 0;
      }
    }
    return true;
  }
}

registerProcessor('voice-recorder', VoiceRecorderProcessor);
