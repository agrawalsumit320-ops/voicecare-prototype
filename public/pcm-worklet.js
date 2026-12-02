class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = [];
    this.bufferSize = 2048;
    this.phase = 0;
    this.lastSample = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    let sum = 0;
    for (let i = 0; i < channel.length; i += 1) {
      const sample = Math.max(-1, Math.min(1, channel[i]));
      sum += sample * sample;
      this.phase += 16000;
      if (this.phase >= sampleRate) {
        this.phase -= sampleRate;
        this.lastSample = sample;
        this.buffer.push(sample < 0 ? sample * 0x8000 : sample * 0x7fff);
      }
    }
    if (this.buffer.length >= this.bufferSize) {
      const pcm = new Int16Array(this.buffer.splice(0, this.bufferSize));
      this.port.postMessage({ pcm: pcm.buffer, rms: Math.sqrt(sum / channel.length) }, [pcm.buffer]);
    }
    return true;
  }
}

registerProcessor("pcm-capture", PcmCaptureProcessor);
