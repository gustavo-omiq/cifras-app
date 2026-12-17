/* Ensaio compartilhado — um Durable Object por link de ensaio.
 *
 * O dono de uma playlist publica um "snapshot" (nome, músicas, tons, notas, cifras já
 * transpostas) e a banda acompanha por um link público. No modo ao vivo o dono manda, por
 * WebSocket, a música e a posição da rolagem; o DO repassa a todos os ouvintes.
 *
 * Rotas (atendidas por handleEnsaio, chamada pelo sync-worker.js):
 *   POST   /ensaio          — cria (só origens do app). Corpo = snapshot. 201 {id, token, rev}
 *   GET    /ensaio/:id      — público. {rev, setlist, live}; 404 se não existe/foi encerrado
 *   PUT    /ensaio/:id      — "Authorization: Bearer <token>". Troca o snapshot, rev++, avisa
 *                             os conectados {t:'setlist', rev}
 *   DELETE /ensaio/:id      — com token. Apaga tudo, avisa {t:'ended'} e fecha os sockets. 204
 *   GET    /ensaio/:id/ws   — WebSocket. "?token=<token>" = dono (navegador não manda cabeçalho
 *                             em WebSocket); sem token = ouvinte
 *
 * O token nunca é guardado: o DO só conhece sha256(token). O Worker calcula o hash e passa
 * adiante (no WebSocket, num cabeçalho interno que o cliente não consegue forjar, porque o
 * Worker sempre o sobrescreve).
 *
 * Gravações: no plano free cada linha gravada no storage conta. Só vão pro storage o snapshot,
 * a rev, o hash do token e {on, i, end} quando MUDAM. line/frac (o dono manda várias por segundo)
 * ficam só em memória — e no anexo do socket do dono (serializeAttachment, que não é
 * storage), pra sobreviverem à hibernação do DO.
 *
 * Storage:
 *   meta  { rev, th, on, i }   th = sha256(token) em hex
 *   snap  ArrayBuffer com o JSON do snapshot em UTF-8. Bytes e não string: o V8 serializa
 *         string com qualquer caractere acima de U+00FF em UTF-16, o que dobraria o tamanho e
 *         passaria do teto de 2 MB por valor do SQLite do DO.
 *
 * Expiração: alarme apaga o ensaio 60 dias depois da última escrita do snapshot (PUT reprograma).
 */
import { DurableObject } from 'cloudflare:workers';

const SNAP_MAX = 1.5 * 1024 * 1024; // valor do SQLite do DO tem teto de 2 MB
const TTL_MS = 60 * 24 * 3600 * 1000;
const ID_RE = /^[a-z0-9]{12}$/;
const WS_OPEN = 1;

const hex = u8 => [...u8].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256hex = async s =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));

/* 12 caracteres [a-z0-9] com sorteio criptográfico; rejeita bytes ≥ 252 pra não viciar
 * os primeiros caracteres do alfabeto (252 = 36 × 7) */
function newId() {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  while (id.length < 12) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < 252 && id.length < 12) id += abc[b % 36];
    }
  }
  return id;
}
const newToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));

/* ---------------------------------------------------------------- Durable Object */

export class Ensaio extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.meta = null;                         // { rev, th, on, i } — espelho do storage
    this.pos = { line: 0, frac: 0, ts: 0 };   // só memória (+ anexo do socket do dono)
    // Com hibernação o objeto é recriado do zero quando volta uma mensagem: recarrega o
    // meta do storage e a última posição do anexo dos sockets do dono.
    ctx.blockConcurrencyWhile(async () => {
      this.meta = (await ctx.storage.get('meta')) || null;
      for (const ws of ctx.getWebSockets('owner')) {
        const a = ws.deserializeAttachment();
        if (a && a.pos && a.pos.ts > this.pos.ts) this.pos = a.pos;
      }
    });
    // ping do cliente respondido pela própria Cloudflare, sem acordar o DO
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
  }

  live() {
    const m = this.meta;
    return { on: !!(m && m.on), i: m ? m.i : 0, end: !!(m && m.end), line: this.pos.line, frac: this.pos.frac, ts: this.pos.ts };
  }

  /* --- RPC (chamado pelo Worker) --- */

  // null = o id já existe (colisão); o Worker sorteia outro
  async create(th, buf) {
    if (this.meta) return null;
    this.meta = { rev: 1, th, on: false, i: 0, end: false };
    this.pos = { line: 0, frac: 0, ts: 0 };
    await this.ctx.storage.put({ meta: this.meta, snap: buf });
    await this.ctx.storage.setAlarm(Date.now() + TTL_MS);
    return { rev: 1 };
  }

  async read() {
    if (!this.meta) return null;
    const snap = await this.ctx.storage.get('snap');
    if (!snap) return null;
    return { rev: this.meta.rev, live: this.live(), snap };
  }

  async replace(th, buf) {
    if (!this.meta) return { status: 404 };
    if (th !== this.meta.th) return { status: 403 };
    this.meta = { ...this.meta, rev: this.meta.rev + 1 };
    await this.ctx.storage.put({ meta: this.meta, snap: buf });
    await this.ctx.storage.setAlarm(Date.now() + TTL_MS);
    this.broadcast(JSON.stringify({ t: 'setlist', rev: this.meta.rev }));
    return { status: 200, rev: this.meta.rev };
  }

  async end(th) {
    if (!this.meta) return { status: 404 };
    if (th !== this.meta.th) return { status: 403 };
    await this.wipe();
    return { status: 204 };
  }

  async alarm() {
    if (this.meta) await this.wipe();
  }

  // avisa, fecha todo mundo e apaga tudo (DELETE ou expiração)
  async wipe() {
    this.meta = null;
    this.pos = { line: 0, frac: 0, ts: 0 };
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send('{"t":"ended"}'); } catch {}
      try { ws.close(1000, 'ended'); } catch {}
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /* --- WebSocket (hibernação) --- */

  async fetch(req) {
    if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket')
      return new Response('esperava WebSocket', { status: 426 });
    if (!this.meta) return new Response('ensaio não encontrado', { status: 404 });
    const th = req.headers.get('X-Ensaio-Th');
    const role = !th ? 'guest' : th === this.meta.th ? 'owner' : null;
    if (!role) return new Response('token inválido', { status: 403 });

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role, pos: this.pos });
    server.send(JSON.stringify({ t: 'hello', rev: this.meta.rev, live: this.live(), role, n: this.guests() }));
    if (role === 'guest') this.notifyPeers();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > 1000) return;
    let m;
    try { m = JSON.parse(msg); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'ping') { ws.send('{"t":"pong"}'); return; } // caso o auto-response não pegue
    const a = ws.deserializeAttachment() || {};
    if (a.role !== 'owner' || m.t !== 'live' || !this.meta) return; // ouvinte não comanda

    const on = !!m.on;
    const i = Number.isInteger(m.i) && m.i >= 0 && m.i < 10000 ? m.i : this.meta.i;
    const line = Number.isFinite(m.line) && m.line >= 0 ? Math.floor(m.line) : 0;
    const frac = Number.isFinite(m.frac) ? Math.min(1, Math.max(0, m.frac)) : 0;
    // end: o dono marcou a música i como finalizada (a banda vê "Fim — próxima: …")
    const end = !!m.end;
    // {on, i, end} vão pro storage só quando mudam; line/frac nunca
    if (on !== this.meta.on || i !== this.meta.i || end !== !!this.meta.end) {
      this.meta = { ...this.meta, on, i, end };
      await this.ctx.storage.put('meta', this.meta);
    }
    this.pos = { line, frac, ts: Date.now() };
    try { ws.serializeAttachment({ role: 'owner', pos: this.pos }); } catch {}
    const out = JSON.stringify({ t: 'live', live: this.live() });
    for (const g of this.ctx.getWebSockets('guest')) {
      try { g.send(out); } catch {}
    }
  }

  async webSocketClose(ws, code) {
    try { ws.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000); } catch {}
    this.left(ws);
  }

  async webSocketError(ws) {
    this.left(ws);
  }

  left(ws) {
    const a = ws.deserializeAttachment() || {};
    if (a.role === 'guest') this.notifyPeers(ws);
  }

  guests(except) {
    return this.ctx.getWebSockets('guest').filter(w => w !== except && w.readyState === WS_OPEN).length;
  }

  notifyPeers(except) {
    const out = JSON.stringify({ t: 'peers', n: this.guests(except) });
    for (const o of this.ctx.getWebSockets('owner')) {
      try { o.send(out); } catch {}
    }
  }

  broadcast(text) {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(text); } catch {}
    }
  }
}

/* ---------------------------------------------------------------- rotas no Worker */

const json = (obj, status, cors) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json', ...cors },
});

/* lê e confere o snapshot: tamanho (413), UTF-8/JSON válido e formato mínimo (400).
 * Guarda os bytes como vieram — o Worker não reescreve o JSON. */
async function readSnap(req, cors) {
  const cl = parseInt(req.headers.get('Content-Length') || '0', 10);
  if (cl > SNAP_MAX) return { err: json({ error: 'ensaio grande demais (máx. 1,5 MB)' }, 413, cors) };
  const buf = await req.arrayBuffer();
  if (buf.byteLength > SNAP_MAX) return { err: json({ error: 'ensaio grande demais (máx. 1,5 MB)' }, 413, cors) };
  if (!buf.byteLength) return { err: json({ error: 'corpo vazio' }, 400, cors) };
  let s;
  try { s = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf)); }
  catch { return { err: json({ error: 'JSON inválido' }, 400, cors) }; }
  if (!s || typeof s !== 'object' || Array.isArray(s) || !Array.isArray(s.songs))
    return { err: json({ error: 'snapshot inválido (falta songs)' }, 400, cors) };
  return { buf };
}

/* hash do token do cabeçalho Authorization; null = ausente/malformado */
async function bearerHash(req) {
  const m = /^Bearer\s+([0-9a-f]{64})$/i.exec(req.headers.get('Authorization') || '');
  return m ? sha256hex(m[1].toLowerCase()) : null;
}

const stubFor = (env, id) => env.ENSAIO.get(env.ENSAIO.idFromName(id));

export async function handleEnsaio(req, env, url, cors, okOrigin) {
  const m = /^\/ensaio(?:\/([^/]+)(\/ws)?)?\/?$/.exec(url.pathname);
  if (!m) return json({ error: 'rota inválida' }, 404, cors);
  const [, id, ws] = m;

  if (!id) {
    if (req.method !== 'POST') return json({ error: 'método não suportado' }, 405, cors);
    // criar só a partir do app (sem Origin = curl/script → 403), como no /proxy
    const origin = req.headers.get('Origin');
    if (origin === null || !okOrigin(origin)) return json({ error: 'origem não permitida' }, 403, cors);
    const { buf, err } = await readSnap(req, cors);
    if (err) return err;
    const token = newToken();
    const th = await sha256hex(token);
    for (let tries = 0; tries < 3; tries++) {
      const nid = newId();
      const r = await stubFor(env, nid).create(th, buf);
      if (r) return json({ id: nid, token, rev: r.rev }, 201, cors);
    }
    return json({ error: 'não consegui gerar um id livre, tente de novo' }, 500, cors);
  }

  if (!ID_RE.test(id)) return json({ error: 'ensaio não encontrado' }, 404, cors);
  const stub = stubFor(env, id);

  if (ws) {
    if (req.method !== 'GET') return json({ error: 'método não suportado' }, 405, cors);
    if ((req.headers.get('Upgrade') || '').toLowerCase() !== 'websocket')
      return json({ error: 'esperava WebSocket' }, 426, cors);
    const token = url.searchParams.get('token');
    const h = new Headers(req.headers);
    h.delete('X-Ensaio-Th'); // o cliente não pode se passar por dono
    if (token) h.set('X-Ensaio-Th', await sha256hex(token.trim().toLowerCase()));
    const u = new URL(url); u.search = ''; // o token não segue adiante
    return stub.fetch(new Request(u, { method: 'GET', headers: h }));
  }

  if (req.method === 'GET') {
    const r = await stub.read();
    if (!r) return json({ error: 'ensaio não encontrado ou encerrado' }, 404, cors);
    // monta o JSON à mão pra não reparsear o snapshot
    const body = '{"rev":' + r.rev + ',"live":' + JSON.stringify(r.live)
      + ',"setlist":' + new TextDecoder().decode(r.snap) + '}';
    return new Response(body, {
      status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors },
    });
  }

  if (req.method === 'PUT' || req.method === 'DELETE') {
    const th = await bearerHash(req);
    if (!th) return json({ error: 'token ausente' }, 401, cors);
    if (req.method === 'PUT') {
      const { buf, err } = await readSnap(req, cors);
      if (err) return err;
      const r = await stub.replace(th, buf);
      if (r.status === 404) return json({ error: 'ensaio não encontrado ou encerrado' }, 404, cors);
      if (r.status === 403) return json({ error: 'token não confere' }, 403, cors);
      return json({ rev: r.rev }, 200, cors);
    }
    const r = await stub.end(th);
    if (r.status === 404) return json({ error: 'ensaio não encontrado ou encerrado' }, 404, cors);
    if (r.status === 403) return json({ error: 'token não confere' }, 403, cors);
    return new Response(null, { status: 204, headers: cors });
  }

  return json({ error: 'método não suportado' }, 405, cors);
}
