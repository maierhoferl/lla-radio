// Address printed by `npm run deploy` in worker/.
const API = ['localhost', '127.0.0.1'].includes(location.hostname) ? `http://${location.hostname}:8787` : 'https://lla-radio.maierhofer-l.workers.dev';
const RATE = 24000;
const MAX_BYTES = 45 * 1024 * 1024; // server accepts 50 MB; about 90 minutes
const MIMES = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/ogg;codecs=opus'];

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
};
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const url = (path, params = {}) => `${API}${path}?${new URLSearchParams({ code: me.code, name: me.name, ...params })}`;

let me = null; // { name, code }
let ws = null;
let state = null; // last state message from the server
let listening = null; // { ctx, next }
let sending = null; // { stream, ctx, recorder, parts, size, started, confirmed, discard }
let starting = false; // from the tap until we are on air
let countdown = 0; // 3, 2, 1 before going on air
let cancelled = false;
const pending = new Set(); // recordings not on the server yet

// ---- connection ----

let retry, pongTimer;
function connect() {
  clearTimeout(retry);
  clearTimeout(pongTimer);
  if (ws) ws.onclose = ws.onmessage = null;
  ws?.close();
  ws = new WebSocket(url('/ws').replace(/^http/, 'ws'));
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => {
    if (listening) say({ t: 'listen', on: true });
    if (sending) say({ t: 'start' });
  };
  ws.onclose = () => {
    state = null;
    render();
    retry = setTimeout(connect, 2000);
  };
  ws.onmessage = ({ data }) => {
    if (typeof data !== 'string') return play(data);
    if (data === 'pong') return clearTimeout(pongTimer);
    const m = JSON.parse(data);
    if (m.t === 'busy') {
      // Someone was faster. If we were already on air (reconnect), keep recording to file.
      if (sending && !sending.confirmed) {
        sending.discard = true;
        stopSending();
        notice(`${m.name} war schneller. Warte kurz, dann bist du dran.`);
      }
      return;
    }
    state = m;
    if (sending && m.devices.find((d) => d.id === m.me)?.sending) sending.confirmed = true;
    render();
  };
}
const say = (m) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));

setInterval(() => {
  if (ws?.readyState !== WebSocket.OPEN) return;
  ws.send('ping');
  clearTimeout(pongTimer);
  pongTimer = setTimeout(connect, 10000);
}, 25000);

document.addEventListener('visibilitychange', () => {
  if (document.hidden || !me) return;
  if (ws?.readyState !== WebSocket.OPEN) connect();
  listening?.ctx.resume();
  stayAwake();
});

let wakeLock;
async function stayAwake() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  if (listening || sending) wakeLock = await navigator.wakeLock?.request('screen').catch(() => null);
}

// iOS: 'playback' ignores the mute switch but blocks the microphone.
function audioSession() {
  if (navigator.audioSession) navigator.audioSession.type = sending || starting ? 'play-and-record' : listening ? 'playback' : 'auto';
}

// ---- listening ----

// The browser may hold back or interrupt sound; then we are not really hearing anything.
const hearing = () => listening?.ctx.state === 'running';

function toggleListen() {
  if (listening && !hearing()) return void listening.ctx.resume();
  if (listening) {
    listening.ctx.close();
    listening = null;
  } else {
    listening = { ctx: new AudioContext({ sampleRate: RATE }), next: 0 };
    listening.ctx.onstatechange = render;
    listening.ctx.resume();
  }
  audioSession();
  stayAwake();
  say({ t: 'listen', on: !!listening });
  render();
}

function play(buf) {
  if (!listening) return;
  const pcm = new Int16Array(buf);
  const { ctx } = listening;
  level(pcm);
  if (ctx.state !== 'running') return;
  if (listening.next < ctx.currentTime) listening.next = ctx.currentTime + 0.3; // refill the jitter buffer
  if (listening.next > ctx.currentTime + 1.5) return; // fell behind: skip to stay live
  const audio = ctx.createBuffer(1, pcm.length, RATE);
  const ch = audio.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
  const src = ctx.createBufferSource();
  src.buffer = audio;
  src.connect(ctx.destination);
  src.start(listening.next);
  listening.next += audio.duration;
}

function level(pcm) {
  let sum = 0;
  for (const s of pcm) sum += s * s;
  const rms = Math.sqrt(sum / pcm.length) / 32768;
  $('needle').style.setProperty('--shake', `${(Math.random() - 0.5) * Math.min(14, rms * 90)}px`);
}

// ---- recording ----

const MIC_ERRORS = {
  NotAllowedError: 'Das Mikrofon ist gesperrt. Erlaube es in den Browser-Einstellungen für diese Seite.',
  // Firefox also reports this when the operating system blocks its microphone access.
  NotFoundError: 'Der Browser findet kein Mikrofon. Ist eines da, sperrt es das System: Auf dem Mac unter Systemeinstellungen > Datenschutz & Sicherheit > Mikrofon, in Windows unter Einstellungen > Datenschutz und Sicherheit > Mikrofon den Browser einschalten und neu starten.',
};

async function startSending() {
  starting = true;
  cancelled = false;
  notice('');
  render();
  audioSession();
  let stream, ctx;
  try {
    ctx = new AudioContext();
    ctx.resume().catch(() => {}); // rejects if closed after a microphone error
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    await ctx.audioWorklet.addModule('worklet.js');
    const mimeType = MIMES.find((m) => MediaRecorder.isTypeSupported(m));
    const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64000 });
    for (countdown = 3; countdown; countdown--) {
      render();
      await new Promise((r) => setTimeout(r, 800));
      const other = state?.devices.find((d) => d.sending);
      if (cancelled) throw { notice: '' };
      if (other) throw { notice: `${other.name} war schneller. Warte kurz, dann bist du dran.` };
    }
    const s = (sending = { stream, ctx, recorder, parts: [], size: 0, started: Date.now(), confirmed: false, discard: false });

    recorder.ondataavailable = ({ data }) => {
      s.parts.push(data);
      s.size += data.size;
      if (s.size > MAX_BYTES && sending === s) {
        stopSending();
        notice('Die Aufnahme war sehr lang und wurde beendet. Du kannst gleich eine neue starten.');
      }
    };
    recorder.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      if (s.discard || !s.size) return;
      upload({ blob: new Blob(s.parts, { type: recorder.mimeType.split(';')[0] }), duration: (s.ended - s.started) / 1000, created: new Date() });
    };
    // Phone call, unplugged microphone: keep what we have.
    stream.getTracks()[0].onended = () => sending === s && stopSending();

    const tap = new AudioWorkletNode(ctx, 'capture', { numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
    tap.port.onmessage = ({ data }) => {
      if (sending !== s) return;
      level(new Int16Array(data));
      if (s.confirmed && ws?.readyState === WebSocket.OPEN && ws.bufferedAmount < 200_000) ws.send(data);
    };
    ctx.createMediaStreamSource(stream).connect(tap);
    recorder.start(1000);
    say({ t: 'start' });
  } catch (e) {
    sending = null;
    stream?.getTracks().forEach((t) => t.stop());
    ctx?.close();
    notice(e.notice ?? MIC_ERRORS[e.name] ?? `Aufnahme geht nicht: ${e.message}`);
  }
  starting = false;
  countdown = 0;
  audioSession();
  stayAwake();
  render();
}

function stopSending() {
  const s = sending;
  sending = null;
  s.ended = Date.now();
  if (s.recorder.state !== 'inactive') s.recorder.stop();
  else s.recorder.onstop();
  s.ctx.close();
  say({ t: 'stop' });
  audioSession();
  stayAwake();
  render();
}

async function upload(item) {
  item.failed = false;
  pending.add(item);
  renderPending();
  try {
    const res = await fetch(url('/recordings', { duration: item.duration }), { method: 'POST', headers: { 'Content-Type': item.blob.type }, body: item.blob });
    if (!res.ok) throw new Error(await res.text());
    pending.delete(item);
  } catch (e) {
    item.failed = e.message;
  }
  renderPending();
}

// ---- display ----

const notice = (text) => ($('notice').textContent = text);

// What is going on right now: [kind (colour), symbol, title, explanation]
function status(live, mine) {
  if (countdown) return ['wait', countdown, 'Gleich geht’s los', 'Sprich, sobald das Feld rot wird.'];
  if (starting) return ['wait', '🎤', 'Mikrofon geht an', 'Fragt der Browser? Tippe auf „Erlauben“.'];
  if (sending && !mine) return ['wait', '🎤', 'Aufnahme läuft', 'Live hört dich gerade niemand.'];
  if (!state) return ['wait', '⏳', 'Verbinde …', 'Einen Moment bitte.'];
  if (mine) {
    const n = state.devices.filter((d) => d.listening && d.id !== state.me).length;
    return ['onair', '🎤', 'Du bist live!', n > 1 ? `${n} Geräte hören dir zu.` : n ? '1 Gerät hört dir zu.' : 'Gerade hört niemand zu. Es wird aber aufgenommen.'];
  }
  if (live && hearing()) return ['hearing', '🔊', `Du hörst ${live.name}`, 'Du bist dran, wenn das Feld wieder hell ist.'];
  if (live) return ['muted', '🔇', `${live.name} spricht`, 'Dein Ton ist aus. Tippe auf „Zuhören“.'];
  if (hearing()) return ['idle', '👂', 'Gerade ist es still', 'Dein Ton ist an. Du hörst, sobald jemand spricht.'];
  return ['muted', '🔇', 'Dein Ton ist aus', 'Tippe auf „Zuhören“.'];
}

function render() {
  const on = !!me;
  $('login').hidden = on;
  $('radio').hidden = $('where').hidden = !on;
  $('code').textContent = on ? `Raum „${me.code}“` : '';

  const devices = state?.devices ?? [];
  const live = devices.find((d) => d.sending);
  const mine = !!live && live.id === state.me;
  const [kind, ...texts] = status(live, mine);
  $('status').hidden = !on;
  $('status').dataset.kind = kind;
  ['status-icon', 'status-title', 'status-text'].forEach((id, i) => {
    if ($(id).textContent !== String(texts[i])) $(id).textContent = texts[i]; // screen readers announce every write
  });
  $('dial').classList.toggle('live', !!live);

  // ponytail: 12 names fit on the dial; the rest are only counted
  const shown = devices.slice(0, 12);
  if (live && !shown.includes(live)) shown[11] = live;
  const at = (i) => (i + 0.5) / shown.length;
  $('stations').replaceChildren(
    ...shown.map((d, i) => {
      const li = el('li', { textContent: d.name + (d.id === state.me ? ' (du)' : ''), title: d.listening ? 'hört zu' : '' });
      li.classList.toggle('listening', d.listening);
      li.classList.toggle('sending', d.sending);
      li.style.cssText = `left:${at(i) * 100}%;transform:translateX(-${at(i) * 100}%);top:${(i % 4) * 25}%;max-width:${Math.min(80, 380 / shown.length)}%`;
      return li;
    }),
  );
  if (devices.length > 12) $('stations').append(el('li', { textContent: `+ ${devices.length - 12} weitere`, style: 'right:0;bottom:0' }));
  $('needle').style.setProperty('--at', live ? at(shown.indexOf(live)) : 0);
  if (!live) $('needle').style.setProperty('--shake', '0px');

  $('listen').textContent = hearing() ? '🔇 Ton ausschalten' : '▶ Zuhören';
  $('listen').classList.toggle('call', !hearing());
  $('record').disabled = starting ? !countdown : !sending && (!state || (live && !mine));
  tick();
  $('alone').hidden = !state || devices.length > 1;
  renderRecordings();
}

function tick() {
  const other = state?.devices.find((d) => d.sending && d.id !== state.me);
  $('record').textContent = sending ? `⏹ Fertig ${mmss((Date.now() - sending.started) / 1000)}` : countdown ? 'Abbrechen' : other ? `${other.name} ist dran` : '🎤 Sprechen';
}
setInterval(tick, 500);
setInterval(renderRecordings, 60000);

let playing = null;
let shownKey = '';
function renderRecordings() {
  if (!state) return;
  const now = Date.now();
  const rows = state.recordings.map((r) => {
    const min = Math.max(1, Math.round((r.expires - now) / 60000));
    return { ...r, left: min > 90 ? `${Math.round(min / 60)} Std.` : `${min} Min.` };
  });
  const key = JSON.stringify([rows.map((r) => [r.id, r.name, r.left]), playing, $('player').paused]);
  if (key === shownKey) return; // keeps keyboard focus while others join and leave
  shownKey = key;
  const focused = document.activeElement.id;
  const open = document.querySelector('#recordings details[open]')?.id;
  $('empty').hidden = rows.length > 0;
  $('recordings').replaceChildren(
    ...rows.map((r) => {
      const time = new Date(r.created).toLocaleString('de-AT', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
      const src = url(`/recordings/${r.id}`);
      const on = playing === r.id && !$('player').paused;
      return el(
        'li',
        {},
        el('button', { id: `play-${r.id}`, className: 'play', textContent: on ? '⏸' : '▶', ariaLabel: `${r.name} ${on ? 'anhalten' : 'abspielen'}`, onclick: () => playRecording(r.id, src) }),
        el('div', {}, el('strong', { textContent: r.name }), el('small', { textContent: `${time}, ${mmss(r.duration)} Min. Wird in ${r.left} gelöscht.` })),
        el(
          'details',
          { id: `more-${r.id}`, open: open === `more-${r.id}`, name: 'more' },
          el('summary', { id: `dots-${r.id}`, textContent: '⋯', ariaLabel: `Mehr zu ${r.name}` }),
          el(
            'div',
            {},
            el('a', { href: src, textContent: 'Herunterladen', download: '' }),
            el('button', { className: 'link', textContent: 'Umbenennen', onclick: () => renameRecording(r) }),
            el('button', { className: 'link', textContent: 'Löschen', onclick: () => deleteRecording(r) }),
          ),
        ),
      );
    }),
  );
  if (focused) $(focused)?.focus();
  if (playing && !rows.some((r) => r.id === playing)) {
    playing = null;
    $('player').hidden = true;
    $('player').removeAttribute('src');
    $('player').load();
  }
}

function playRecording(id, src) {
  if (playing === id && !$('player').paused) return $('player').pause();
  if (playing !== id) $('player').src = src;
  playing = id;
  $('player').hidden = false;
  $('player').play().catch((e) => e.name !== 'AbortError' && notice('Dieses Gerät kann die Aufnahme nicht abspielen. Lade sie herunter.'));
  renderRecordings();
}

function change(m) {
  if (!state) return notice('Gerade keine Verbindung. Versuch es gleich nochmal.');
  notice('');
  say(m);
}

function renameRecording({ id, name }) {
  const next = prompt('Name der Aufnahme (höchstens 60 Zeichen)', name)?.trim();
  if (next && next !== name) change({ t: 'rename', id, name: next });
}

function deleteRecording({ id, name }) {
  if (confirm(`„${name}“ für alle im Raum löschen? Das lässt sich nicht rückgängig machen.`)) change({ t: 'delete', id });
}

function renderPending() {
  $('pending').replaceChildren(
    ...[...pending].map((p) => {
      if (!p.failed) return el('li', {}, el('div', {}, el('strong', { textContent: 'Aufnahme wird gespeichert …' })));
      p.href ??= URL.createObjectURL(p.blob);
      const ext = { 'audio/mp4': 'm4a', 'audio/webm': 'webm', 'audio/ogg': 'ogg' }[p.blob.type];
      return el(
        'li',
        {},
        el('div', {}, el('strong', { textContent: 'Aufnahme nicht gespeichert' }), el('small', { textContent: `Sie liegt nur auf diesem Gerät (${p.failed}).` })),
        el('button', { className: 'link', textContent: 'Nochmal versuchen', onclick: () => upload(p) }),
        el('a', { href: p.href, download: `LLA-Radio-Ö9.${ext}`, textContent: 'Herunterladen' }),
      );
    }),
  );
}

// ---- start ----

$('login').onsubmit = (e) => {
  e.preventDefault();
  me = { name: $('name').value.trim(), code: $('room').value.trim().toLowerCase() };
  if (!me.name || me.code.length < 4) return void (me = null);
  localStorage.setItem('lla-radio', JSON.stringify(me));
  connect();
  toggleListen(); // this tap allows sound, so listening works right away
};
$('leave').onclick = () => {
  if (pending.size && !confirm('Eine Aufnahme ist noch nicht gespeichert und geht verloren. Trotzdem verlassen?')) return;
  if (sending) return notice('Beende zuerst die Aufnahme.');
  pending.clear();
  localStorage.removeItem('lla-radio');
  location.reload();
};
$('listen').onclick = toggleListen;
$('record').onclick = () => (sending ? stopSending() : starting ? (cancelled = true) : startSending());
$('player').onplay = $('player').onpause = renderRecordings;
addEventListener('beforeunload', (e) => (sending || pending.size) && e.preventDefault());

me = JSON.parse(localStorage.getItem('lla-radio') ?? 'null');
if (me) connect();
render();
