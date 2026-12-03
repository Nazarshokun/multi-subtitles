// Multi Subtitles: audio-thread tap. Mixes the captured tab sound to mono and hands it
// to offscreen.js in blocks, each stamped with the frame number where it starts.
class MultiSubTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 4096;
    this.buf = new Float32Array(this.size);
    this.n = 0;
    this.first = 0;
  }

  process(inputs) {
    const chans = inputs[0] || [];
    const len = chans.length ? chans[0].length : 128;
    if (this.n + len > this.size) this.flush();
    if (this.n === 0) this.first = currentFrame;
    if (chans.length) {
      const k = 1 / chans.length;
      for (let i = 0; i < len; i++) {
        let s = 0;
        for (let c = 0; c < chans.length; c++) s += chans[c][i];
        this.buf[this.n + i] = s * k;
      }
    } else {
      this.buf.fill(0, this.n, this.n + len);
    }
    this.n += len;
    return true;
  }

  flush() {
    const data = this.buf.slice(0, this.n);
    this.port.postMessage({ frame: this.first, data }, [data.buffer]);
    this.n = 0;
  }
}

registerProcessor('multisub-tap', MultiSubTap);
