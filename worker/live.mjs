// Self-check: starts the worker locally with a short retention and exercises it end to end.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const RETENTION = 8000;
const port = 8799;
const http = `http://127.0.0.1:${port}`;
const dev = spawn('npx', ['wrangler', 'dev', '--port', port, '--var', `RETENTION_MS:${RETENTION}`, '--persist-to', mkdtempSync(tmpdir() + '/lla-')], { stdio: 'pipe', detached: true });
let log = '';
dev.stdout.on('data', (d) => (log += d));
dev.stderr.on('data', (d) => (log += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const join = async (name, code = 'test') => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?code=${code}&name=${name}`);
  ws.binaryType = 'arraybuffer';
  const c = { ws, audio: 0, state: null, busy: null, say: (m) => ws.send(JSON.stringify(m)) };
  ws.onmessage = ({ data }) => {
    if (typeof data !== 'string') return void (c.audio += data.byteLength);
    const m = JSON.parse(data);
    if (m.t === 'state') c.state = m;
    if (m.t === 'busy') c.busy = m.name;
  };
  await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = no)));
  return c;
};

try {
  for (let i = 0; ; i++) {
    if (await fetch(http).catch(() => null)) break;
    assert.ok(i < 60, 'worker did not start');
    await sleep(500);
  }
  assert.equal((await fetch(`${http}/recordings/x?code=ab`)).status, 400);

  const [a, b, c, other] = [await join('Anna'), await join('Bert'), await join('Cora'), await join('Fremd', 'anderer')];
  b.say({ t: 'listen', on: true });
  other.say({ t: 'listen', on: true });
  a.ws.send(new ArrayBuffer(4800)); // not sending yet: must be ignored
  a.say({ t: 'start' });
  await sleep(200);
  a.ws.send(new ArrayBuffer(4800));
  c.say({ t: 'start' });
  await sleep(300);
  assert.equal(b.audio, 4800, 'listener hears sender');
  assert.equal(a.audio + c.audio + other.audio, 0, 'nobody else does');
  assert.equal(c.busy, 'Anna');
  assert.deepEqual(b.state.devices.map((d) => [d.name, d.listening, d.sending]), [['Anna', false, true], ['Bert', true, false], ['Cora', false, false]]);
  a.ws.close();
  await sleep(300);
  assert.equal(b.state.devices.length, 2, 'leaving frees the channel');

  const file = new Uint8Array(2.5 * 1024 * 1024).map((_, i) => (i * 31) >> 3);
  const post = (type) => fetch(`${http}/recordings?code=test&name=Anna&duration=61`, { method: 'POST', headers: { 'Content-Type': type }, body: file });
  assert.equal((await post('text/html')).status, 415);
  const { id } = await (await post('audio/mp4;codecs=mp4a.40.2')).json();
  await sleep(200);
  assert.equal(b.state.recordings[0].id, id);
  assert.equal(b.state.recordings[0].size, file.length);
  const full = await fetch(`${http}/recordings/${id}?code=test`);
  assert.match(full.headers.get('content-disposition'), /LLA-Radio-%C3%969_.*_Anna\.m4a/);
  assert.deepEqual(new Uint8Array(await full.arrayBuffer()), file);
  const part = await fetch(`${http}/recordings/${id}?code=test`, { headers: { Range: 'bytes=1048570-2097160' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-length'), '1048591');
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), file.slice(1048570, 2097161));
  assert.equal((await fetch(`${http}/recordings/${id}?code=anderer`)).status, 404, 'other rooms cannot fetch it');

  const gone = (await (await post('audio/mp4')).json()).id;
  other.say({ t: 'delete', id }); // other room: must have no effect
  b.say({ t: 'rename', id, name: '  Probe / Lied 1 ' + 'x'.repeat(44) + '🎵' }); // limit cuts the emoji in half
  b.say({ t: 'rename', id, name: '   ' }); // empty: ignored
  b.say({ t: 'delete', id: gone });
  await sleep(300);
  assert.deepEqual(b.state.recordings.map((r) => [r.id, r.name]), [[id, 'Probe / Lied 1 ' + 'x'.repeat(44)]]);
  assert.equal((await fetch(`${http}/recordings/${gone}?code=test`)).status, 404, 'deleted recording is gone');
  const renamed = await fetch(`${http}/recordings/${id}?code=test`, { headers: { Range: 'bytes=0-1' } });
  assert.match(renamed.headers.get('content-disposition'), /_Probe%20%2F%20Lied%201%20x+\.m4a/);

  await sleep(RETENTION + 1500);
  assert.equal(b.state.recordings.length, 0, 'expired recording leaves the list');
  assert.equal((await fetch(`${http}/recordings/${id}?code=test`)).status, 404);
  console.log('live ok');
} catch (e) {
  console.error(log);
  throw e;
} finally {
  process.kill(-dev.pid);
}
process.exit(0);
