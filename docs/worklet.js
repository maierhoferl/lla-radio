// Turns microphone input at any sample rate into 100 ms blocks of 24 kHz, 16-bit mono.
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 24000;
    this.need = this.ratio;
    this.acc = 0;
    this.out = new Int16Array(2400);
    this.n = 0;
  }

  process([input]) {
    const ch = input[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      // Average the input over each output sample; also a cheap low-pass filter.
      let rest = 1;
      while (rest > 1e-9) {
        const take = Math.min(rest, this.need);
        this.acc += ch[i] * take;
        rest -= take;
        this.need -= take;
        if (this.need > 1e-9) continue;
        this.out[this.n++] = Math.max(-1, Math.min(1, this.acc / this.ratio)) * 32767;
        this.acc = 0;
        this.need = this.ratio;
        if (this.n === this.out.length) {
          this.port.postMessage(this.out.buffer, [this.out.buffer]);
          this.out = new Int16Array(2400);
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('capture', Capture);
