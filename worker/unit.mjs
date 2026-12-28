// Self-check for the pure logic: network identity, byte ranges, resampling.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { networkOf, parseRange } from './net.js';

assert.equal(networkOf('1.2.3.4'), '1.2.3.4');
assert.equal(networkOf('2001:db8:0:1:aaaa::1'), networkOf('2001:0db8::1:bbbb:2:3:4'));
assert.notEqual(networkOf('2001:db8:0:1::1'), networkOf('2001:db8:0:2::1'));
assert.deepEqual(parseRange('bytes=0-1', 10), [0, 1]);
assert.deepEqual(parseRange('bytes=5-', 10), [5, 9]);
assert.deepEqual(parseRange('bytes=-3', 10), [7, 9]);
assert.equal(parseRange(null, 10), null);
assert.equal(parseRange('bytes=10-', 10), false);

// Resampler: one second in must give one second out, at any input rate.
const source = readFileSync(new URL('../docs/worklet.js', import.meta.url), 'utf8');
for (const rate of [16000, 44100, 48000]) {
  let made;
  const blocks = [];
  const Base = class { port = { postMessage: (b) => blocks.push(new Int16Array(b)) }; };
  new Function('sampleRate', 'AudioWorkletProcessor', 'registerProcessor', source)(rate, Base, (_, C) => (made = C));
  const p = new made();
  p.process([[new Float32Array(rate * 2).fill(0.5)]]);
  assert.ok(Math.abs(blocks.length - 20) <= 1, `${rate}: ${blocks.length} blocks`);
  assert.ok(blocks.flatMap((b) => [...b]).every((s) => Math.abs(s - 16383) <= 1));
}
console.log('unit ok');
