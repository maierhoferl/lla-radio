import { DurableObject } from 'cloudflare:workers';
import { networkOf, parseRange } from './net.js';

const CHUNK = 1024 * 1024; // SQLite rows in Durable Objects max out at 2 MB
const MAX_FILE = 50 * CHUNK;
const MAX_ROOM = 1024 * CHUNK; // free plan: 5 GB per account
const STALE_SOCKET = 150_000;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Max-Age': '86400',
};

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const code = (new URL(req.url).searchParams.get('code') ?? '').trim().toLowerCase();
    if (code.length < 4 || code.length > 64) return new Response('Raumcode fehlt', { status: 400, headers: CORS });
    // The network is part of the room's identity: other networks cannot address it at all.
    const network = networkOf(req.headers.get('CF-Connecting-IP') ?? 'local');
    const res = await env.ROOM.get(env.ROOM.idFromName(`${network}|${code}`)).fetch(req);
    if (res.webSocket) return res;
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
    return out;
  },
};

// Lone surrogates (\p{Cs}, e.g. an emoji cut in half) would make encodeURIComponent throw on download.
const clean = (s, max) => String(s ?? '').trim().slice(0, max).replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').trim();
const cleanName = (s) => clean(s, 24) || 'Gerät';

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.retention = Number(env.RETENTION_MS);
    this.lastAudio = 0; // lost on hibernation, which only happens when nobody is sending
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS rec (id TEXT PRIMARY KEY, name TEXT, mime TEXT, size INTEGER, duration INTEGER, created INTEGER, ready INTEGER);
      CREATE TABLE IF NOT EXISTS chunk (rec TEXT, i INTEGER, data BLOB, PRIMARY KEY (rec, i));
    `);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/ws' && req.headers.get('Upgrade') === 'websocket') return this.connect(url);
    if (url.pathname === '/recordings' && req.method === 'POST') return this.upload(req, url);
    const m = /^\/recordings\/([\w-]+)$/.exec(url.pathname);
    if (m && req.method === 'GET') return this.download(m[1], req);
    return new Response('Nicht gefunden', { status: 404 });
  }

  // ---- live ----

  connect(url) {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      id: crypto.randomUUID(),
      name: cleanName(url.searchParams.get('name')),
      joined: Date.now(),
      listening: false,
      sending: false,
    });
    this.broadcast();
    return new Response(null, { status: 101, webSocket: client });
  }

  peers(except) {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws !== except && ws.readyState === WebSocket.OPEN)
      .map((ws) => ({ ws, ...ws.deserializeAttachment() }))
      .sort((a, b) => a.joined - b.joined);
  }

  update(ws, patch) {
    ws.serializeAttachment({ ...ws.deserializeAttachment(), ...patch });
  }

  broadcast(gone) {
    const peers = this.peers(gone).filter(({ ws, joined }) => {
      const seen = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? joined;
      if (Date.now() - seen < STALE_SOCKET) return true;
      ws.close(1001, 'stale');
      return false;
    });
    const devices = peers.map(({ id, name, listening, sending }) => ({ id, name, listening, sending }));
    const recordings = this.sql
      .exec('SELECT id, name, mime, size, duration, created FROM rec WHERE ready = 1 AND created > ? ORDER BY created DESC', Date.now() - this.retention)
      .toArray()
      .map(({ created, ...r }) => ({ ...r, created, expires: created + this.retention }));
    for (const { ws, id } of peers) this.send(ws, JSON.stringify({ t: 'state', me: id, now: Date.now(), devices, recordings }));
  }

  send(ws, data) {
    try {
      ws.send(data);
    } catch {} // socket died; its close event cleans up
  }

  webSocketMessage(ws, msg) {
    if (typeof msg !== 'string') {
      if (!ws.deserializeAttachment().sending || msg.byteLength > 65536) return;
      this.lastAudio = Date.now();
      for (const p of this.peers(ws)) if (p.listening) this.send(p.ws, msg);
      return;
    }
    let m;
    try {
      m = JSON.parse(msg);
    } catch {
      return;
    }
    if (m?.t === 'listen') this.update(ws, { listening: !!m.on });
    else if (m?.t === 'stop') this.update(ws, { sending: false });
    else if (m?.t === 'start') {
      const other = this.peers(ws).find((p) => p.sending);
      // A phone that dropped off the network must not block the channel forever.
      if (other && Date.now() - this.lastAudio < 5000) return this.send(ws, JSON.stringify({ t: 'busy', name: other.name }));
      if (other) this.update(other.ws, { sending: false });
      this.lastAudio = Date.now();
      this.update(ws, { sending: true });
    } else if (m?.t === 'rename' && clean(m.name, 60)) {
      this.sql.exec('UPDATE rec SET name = ? WHERE id = ? AND ready = 1', clean(m.name, 60), String(m.id));
    } else if (m?.t === 'delete') {
      // Everyone in the room may rename and delete: devices have no lasting identity to check against.
      this.remove(String(m.id));
    } else return;
    this.broadcast();
  }

  webSocketClose(ws) {
    this.broadcast(ws);
  }

  webSocketError(ws) {
    this.broadcast(ws);
  }

  // ---- recordings ----

  async upload(req, url) {
    const mime = (req.headers.get('Content-Type') ?? '').split(';')[0];
    if (!/^audio\/(mp4|webm|ogg)$/.test(mime) || !req.body) return new Response('Kein Audio', { status: 415 });
    const used = this.sql.exec('SELECT COALESCE(SUM(size), 0) AS n FROM rec').one().n;
    if (used + Number(req.headers.get('Content-Length') ?? 0) > MAX_ROOM) return new Response('Speicher voll', { status: 507 });

    const id = crypto.randomUUID();
    const duration = Math.max(0, Math.round(Number(url.searchParams.get('duration')) || 0));
    // Row goes in first (not ready) so the alarm also removes uploads that die halfway.
    this.sql.exec('INSERT INTO rec VALUES (?, ?, ?, 0, ?, ?, 0)', id, cleanName(url.searchParams.get('name')), mime, duration, Date.now());
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + this.retention);

    try {
      const buf = new Uint8Array(CHUNK);
      let fill = 0;
      let i = 0;
      const flush = () => {
        if (fill) this.sql.exec('INSERT INTO chunk VALUES (?, ?, ?)', id, i++, buf.slice(0, fill).buffer);
        fill = 0;
      };
      let size = 0;
      for await (const part of req.body) {
        size += part.byteLength;
        if (size > MAX_FILE) throw new RangeError();
        for (let o = 0; o < part.byteLength; ) {
          const n = Math.min(CHUNK - fill, part.byteLength - o);
          buf.set(part.subarray(o, o + n), fill);
          fill += n;
          o += n;
          if (fill === CHUNK) flush();
        }
      }
      flush();
      if (!size) throw new Error('empty');
      this.sql.exec('UPDATE rec SET size = ?, ready = 1 WHERE id = ?', size, id);
    } catch (e) {
      this.remove(id);
      return e instanceof RangeError ? new Response('Datei zu groß', { status: 413 }) : new Response('Upload abgebrochen', { status: 400 });
    }
    this.broadcast();
    return Response.json({ id });
  }

  download(id, req) {
    const [rec] = this.sql.exec('SELECT * FROM rec WHERE id = ? AND ready = 1 AND created > ?', id, Date.now() - this.retention).toArray();
    if (!rec) return new Response('Aufnahme gibt es nicht mehr', { status: 404 });
    // Safari refuses to play audio from servers without range support.
    const range = parseRange(req.headers.get('Range'), rec.size);
    if (range === false) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${rec.size}` } });
    const [start, end] = range ?? [0, rec.size - 1];

    const { readable, writable } = new FixedLengthStream(end - start + 1);
    const pump = async () => {
      const w = writable.getWriter();
      for (let i = Math.floor(start / CHUNK); i * CHUNK <= end; i++) {
        const [row] = this.sql.exec('SELECT data FROM chunk WHERE rec = ? AND i = ?', id, i).toArray();
        if (!row) return w.abort('expired');
        await w.write(new Uint8Array(row.data).subarray(Math.max(0, start - i * CHUNK), end + 1 - i * CHUNK));
      }
      await w.close();
    };
    pump().catch(() => {}); // listener went away mid-download

    const when = new Date(rec.created).toLocaleString('sv-SE', { timeZone: 'Europe/Vienna' }).slice(0, 16).replace(' ', '_').replace(':', '-');
    const ext = { 'audio/mp4': 'm4a', 'audio/webm': 'webm', 'audio/ogg': 'ogg' }[rec.mime];
    const file = encodeURIComponent(`LLA-Radio-Ö9_${when}_${rec.name}.${ext}`).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
    return new Response(readable, {
      status: range ? 206 : 200,
      headers: {
        'Content-Type': rec.mime,
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `attachment; filename="LLA-Radio.${ext}"; filename*=UTF-8''${file}`,
        ...(range && { 'Content-Range': `bytes ${start}-${end}/${rec.size}` }),
      },
    });
  }

  remove(id) {
    this.sql.exec('DELETE FROM chunk WHERE rec = ?', id);
    this.sql.exec('DELETE FROM rec WHERE id = ?', id);
  }

  async alarm() {
    for (const { id } of this.sql.exec('SELECT id FROM rec WHERE created <= ?', Date.now() - this.retention).toArray()) this.remove(id);
    const next = this.sql.exec('SELECT MIN(created) AS t FROM rec').one().t;
    if (next !== null) await this.ctx.storage.setAlarm(next + this.retention);
    this.broadcast();
  }
}
