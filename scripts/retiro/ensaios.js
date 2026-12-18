'use strict';
/* Ensaio compartilhado servido pelo PC — o MESMO contrato de worker/ensaio.js (o Worker da
 * Cloudflare), para o app e a página da banda não perceberem diferença:
 *
 *   POST   /ensaio          — cria (só origens permitidas; sem Origin → 403). 201 {id, token, rev}
 *   GET    /ensaio/:id      — público. {rev, live, setlist}; 404 se não existe/foi encerrado
 *   PUT    /ensaio/:id      — "Authorization: Bearer <token>". Troca o snapshot, rev++, avisa {t:'setlist', rev}
 *   DELETE /ensaio/:id      — com token. Avisa {t:'ended'}, fecha os sockets e apaga. 204
 *   GET    /ensaio/:id/ws   — WebSocket. "?token=<token>" = dono; sem token = ouvinte
 *
 * Diferença do Worker: em vez do Durable Object, cada ensaio é um arquivo
 * <pasta>/<id>.json (escrita atômica: arquivo temporário + rename), carregado na subida — o PC
 * pode desligar e religar sem o app perder o link. Como no Worker, só vão para o disco o
 * snapshot, a rev, o hash do token e {on, i, end} quando mudam; line/frac ficam só na memória.
 * O token nunca é guardado: só sha256(token). Expira 60 dias depois da última escrita do snapshot. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const WS = require('./ws.js');

const SNAP_MAX = 1.5 * 1024 * 1024;
const TTL_MS = 60 * 24 * 3600 * 1000;
const ID_RE = /^[a-z0-9]{12}$/;

const sha256hex = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
/* 12 caracteres [a-z0-9]; rejeita bytes ≥ 252 pra não viciar o alfabeto (252 = 36 × 7) */
function newId() {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  while (id.length < 12) for (const b of crypto.randomBytes(16)) if (b < 252 && id.length < 12) id += abc[b % 36];
  return id;
}
const newToken = () => crypto.randomBytes(32).toString('hex');

/* mesmos cabeçalhos do Worker na rota /ensaio (CORS aberto: PUT/DELETE valem pelo token).
 * Allow-Private-Network: o Chrome pede isso quando um site público fala com a rede local. */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Base-Rev',
  'Access-Control-Expose-Headers': 'X-Sync-Rev, X-Sync-Time',
  'Access-Control-Max-Age': '86400',
  'Access-Control-Allow-Private-Network': 'true',
  'Vary': 'Origin',
};
function json(res, obj, status, extra = {}) {
  const corpo = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(corpo), ...CORS, ...extra });
  res.end(corpo);
}

/* ---------- disco ---------- */
function gravarAtomico(arq, texto) {
  const tmp = `${arq}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, texto);
  for (let t = 0; ; t++) {
    try { fs.renameSync(tmp, arq); return; } catch (e) {
      // Windows: o antivírus/indexador às vezes segura o arquivo por um instante
      if (t < 5 && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY')) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); continue;
      }
      try { fs.unlinkSync(tmp); } catch {}
      throw e;
    }
  }
}

class Ensaios {
  /** pasta: onde ficam os <id>.json; log(texto): uma linha no console */
  constructor(pasta, log) {
    this.pasta = pasta;
    this.log = log;
    this.mapa = new Map(); // id → { id, rev, th, on, i, end, exp, snap (texto), nome, musicas, pos, socks:Set }
    fs.mkdirSync(pasta, { recursive: true });
    this.carregar();
    setInterval(() => this.varrerExpirados(), 3600 * 1000).unref();
  }

  arq(id) { return path.join(this.pasta, `${id}.json`); }

  carregar() {
    for (const nomeArq of fs.readdirSync(this.pasta)) {
      const cheio = path.join(this.pasta, nomeArq);
      if (nomeArq.endsWith('.tmp')) { try { fs.unlinkSync(cheio); } catch {} continue; } // sobra de queda no meio da escrita
      const m = /^([a-z0-9]{12})\.json$/.exec(nomeArq);
      if (!m) continue;
      try {
        const d = JSON.parse(fs.readFileSync(cheio, 'utf8'));
        if (d.id !== m[1] || typeof d.snap !== 'string' || !/^[0-9a-f]{64}$/.test(d.th)) throw new Error('formato inesperado');
        const e = { id: d.id, rev: d.rev | 0 || 1, th: d.th, on: !!d.on, i: Number.isInteger(d.i) ? d.i : 0, end: !!d.end,
          exp: +d.exp || Date.now() + TTL_MS, snap: d.snap, pos: { line: 0, frac: 0, ts: 0 }, socks: new Set() };
        this.resumir(e, JSON.parse(d.snap));
        if (e.exp <= Date.now()) { fs.unlinkSync(cheio); this.log(`ensaio ${e.id} expirou (60 dias sem atualização) e foi apagado`); continue; }
        this.mapa.set(e.id, e);
      } catch (erro) {
        this.log(`AVISO: não consegui ler ${nomeArq} (${erro.message}); ficou de fora`);
      }
    }
  }

  resumir(e, s) { e.nome = typeof s.name === 'string' ? s.name.slice(0, 120) : ''; e.musicas = Array.isArray(s.songs) ? s.songs.length : 0; }

  salvar(e) {
    gravarAtomico(this.arq(e.id), JSON.stringify({ v: 1, id: e.id, rev: e.rev, th: e.th, on: e.on, i: e.i, end: e.end, exp: e.exp, snap: e.snap }));
  }

  obter(id) {
    const e = this.mapa.get(id);
    if (e && e.exp <= Date.now()) { this.apagar(e); this.log(`ensaio ${id} expirou e foi apagado`); return null; }
    return e || null;
  }

  varrerExpirados() { for (const id of [...this.mapa.keys()]) this.obter(id); }

  /* avisa, fecha todo mundo e apaga (DELETE ou expiração) */
  apagar(e) {
    this.mapa.delete(e.id);
    for (const s of [...e.socks]) { try { s.ws.send('{"t":"ended"}'); } catch {} try { s.ws.close(1000, 'ended'); } catch {} }
    e.socks.clear();
    try { fs.unlinkSync(this.arq(e.id)); } catch {}
  }

  live(e) { return { on: e.on, i: e.i, end: e.end, line: e.pos.line, frac: e.pos.frac, ts: e.pos.ts }; }
  guests(e, except) { let n = 0; for (const s of e.socks) if (s.role === 'guest' && s !== except && s.ws.readyState === WS.ABERTO) n++; return n; }
  notifyPeers(e, except) {
    const out = JSON.stringify({ t: 'peers', n: this.guests(e, except) });
    for (const s of e.socks) if (s.role === 'owner') try { s.ws.send(out); } catch {}
  }

  /** resumo para a página do PC (nunca inclui token/hash) */
  listar() {
    this.varrerExpirados();
    return [...this.mapa.values()].map(e => ({
      id: e.id, nome: e.nome, musicas: e.musicas, aoVivo: e.on, conectados: this.guests(e),
      dono: [...e.socks].some(s => s.role === 'owner'),
    }));
  }

  /* ---------- HTTP ---------- */

  /** rota já sem query; okOrigin(origin) decide quem pode criar */
  async http(req, res, rota, okOrigin) {
    const m = /^\/ensaio(?:\/([^/]+)(\/ws)?)?\/?$/.exec(rota);
    if (!m) return json(res, { error: 'rota inválida' }, 404);
    const [, id, ws] = m;
    const quem = ipDe(req.socket);

    if (!id) {
      if (req.method !== 'POST') return json(res, { error: 'método não suportado' }, 405);
      const origin = req.headers.origin;
      if (origin === undefined || !okOrigin(origin)) {
        this.log(`${quem}  criação recusada: origem não permitida (${origin === undefined ? 'sem Origin' : String(origin).slice(0, 80)})`);
        return json(res, { error: 'origem não permitida' }, 403);
      }
      const snap = await lerSnap(req, res);
      if (!snap) return;
      const token = newToken();
      let nid; do nid = newId(); while (this.mapa.has(nid));
      const e = { id: nid, rev: 1, th: sha256hex(token), on: false, i: 0, end: false, exp: Date.now() + TTL_MS,
        snap: snap.texto, pos: { line: 0, frac: 0, ts: 0 }, socks: new Set() };
      this.resumir(e, snap.obj);
      this.salvar(e);
      this.mapa.set(nid, e);
      this.log(`${quem}  ENSAIO CRIADO ${nid}: “${e.nome}” (${e.musicas} música(s))`);
      return json(res, { id: nid, token, rev: 1 }, 201);
    }

    if (!ID_RE.test(id)) return json(res, { error: 'ensaio não encontrado' }, 404);

    if (ws) {
      if (req.method !== 'GET') return json(res, { error: 'método não suportado' }, 405);
      return json(res, { error: 'esperava WebSocket' }, 426); // pedido de upgrade vai por this.upgrade
    }

    if (req.method === 'GET') {
      const e = this.obter(id);
      if (!e) return json(res, { error: 'ensaio não encontrado ou encerrado' }, 404);
      const corpo = '{"rev":' + e.rev + ',"live":' + JSON.stringify(this.live(e)) + ',"setlist":' + e.snap + '}';
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(corpo), 'Cache-Control': 'no-store', ...CORS });
      res.end(corpo);
      return;
    }

    if (req.method === 'PUT' || req.method === 'DELETE') {
      const b = /^Bearer\s+([0-9a-f]{64})$/i.exec(req.headers.authorization || '');
      if (!b) return json(res, { error: 'token ausente' }, 401);
      const th = sha256hex(b[1].toLowerCase());
      if (req.method === 'PUT') {
        const snap = await lerSnap(req, res);
        if (!snap) return;
        const e = this.obter(id);
        if (!e) return json(res, { error: 'ensaio não encontrado ou encerrado' }, 404);
        if (!igual(th, e.th)) return json(res, { error: 'token não confere' }, 403);
        e.rev++; e.snap = snap.texto; e.exp = Date.now() + TTL_MS;
        this.resumir(e, snap.obj);
        this.salvar(e);
        const out = JSON.stringify({ t: 'setlist', rev: e.rev });
        for (const s of e.socks) try { s.ws.send(out); } catch {}
        this.log(`${quem}  ensaio ${id} atualizado (rev ${e.rev}, ${e.musicas} música(s)) — avisados ${e.socks.size}`);
        return json(res, { rev: e.rev }, 200);
      }
      const e = this.obter(id);
      if (!e) return json(res, { error: 'ensaio não encontrado ou encerrado' }, 404);
      if (!igual(th, e.th)) return json(res, { error: 'token não confere' }, 403);
      this.apagar(e);
      this.log(`${quem}  ensaio ${id} ENCERRADO pelo dono (“${e.nome}”)`);
      res.writeHead(204, CORS); res.end();
      return;
    }
    return json(res, { error: 'método não suportado' }, 405);
  }

  /* ---------- WebSocket ---------- */

  /** pedido de upgrade; true = era do ensaio (atendido ou recusado aqui) */
  upgrade(req, soquete, head, rota, query) {
    const m = /^\/ensaio\/([^/]+)\/ws\/?$/.exec(rota);
    if (!m) return false;
    const quem = ipDe(soquete);
    if (req.method !== 'GET') { WS.recusar(soquete, '405 Method Not Allowed', '{"error":"método não suportado"}', CORS); return true; }
    if (!ID_RE.test(m[1])) { WS.recusar(soquete, '404 Not Found', '{"error":"ensaio não encontrado"}', CORS); return true; }
    const e = this.obter(m[1]);
    if (!e) { WS.recusar(soquete, '404 Not Found', 'ensaio não encontrado'); return true; }
    const token = new URLSearchParams(query).get('token');
    const role = !token ? 'guest' : igual(sha256hex(token.trim().toLowerCase()), e.th) ? 'owner' : null;
    if (!role) { this.log(`${quem}  conexão recusada no ensaio ${e.id}: token inválido`); WS.recusar(soquete, '403 Forbidden', 'token inválido'); return true; }

    const ws = WS.aceitar(req, soquete, head);
    if (!ws) { this.log(`${quem}  conexão recusada (limite de conexões ou pedido inválido)`); return true; }
    const s = { ws, role };
    e.socks.add(s);
    ws.send(JSON.stringify({ t: 'hello', rev: e.rev, live: this.live(e), role, n: this.guests(e) }));
    if (role === 'guest') this.notifyPeers(e);
    this.log(`${quem}  ${role === 'owner' ? 'QUEM CONDUZ conectou' : 'aparelho da banda conectou'} — ensaio ${e.id} (${this.guests(e)} da banda)`);

    ws.onmessage = msg => this.mensagem(e, s, msg);
    ws.onclose = () => {
      if (!e.socks.delete(s)) return; // já tirado (ensaio apagado)
      if (role === 'guest') this.notifyPeers(e, s);
      this.log(`${quem}  ${role === 'owner' ? 'quem conduz saiu' : 'aparelho da banda saiu'} — ensaio ${e.id} (${this.guests(e)} da banda)`);
    };
    return true;
  }

  mensagem(e, s, msg) {
    if (msg === '{"t":"ping"}') { s.ws.send('{"t":"pong"}'); return; } // igual ao auto-response da Cloudflare
    if (msg.length > 1000) return;
    let m;
    try { m = JSON.parse(msg); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'ping') { s.ws.send('{"t":"pong"}'); return; }
    if (s.role !== 'owner' || m.t !== 'live' || this.mapa.get(e.id) !== e) return; // ouvinte não comanda
    const on = !!m.on;
    const i = Number.isInteger(m.i) && m.i >= 0 && m.i < 10000 ? m.i : e.i;
    const line = Number.isFinite(m.line) && m.line >= 0 ? Math.floor(m.line) : 0;
    const frac = Number.isFinite(m.frac) ? Math.min(1, Math.max(0, m.frac)) : 0;
    const end = !!m.end;
    if (on !== e.on || i !== e.i || end !== e.end) {
      const ligou = on !== e.on;
      e.on = on; e.i = i; e.end = end;
      try { this.salvar(e); } catch (erro) { this.log(`AVISO: não consegui gravar o ensaio ${e.id}: ${erro.message}`); }
      if (ligou) this.log(`ensaio ${e.id}: ao vivo ${on ? 'LIGADO' : 'desligado'}`);
    }
    e.pos = { line, frac, ts: Date.now() };
    const out = JSON.stringify({ t: 'live', live: this.live(e) });
    for (const g of e.socks) if (g.role === 'guest') try { g.ws.send(out); } catch {}
  }
}

/* comparação em tempo constante dos hashes */
const igual = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length
  && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const ipDe = soquete => String(soquete.remoteAddress || '?').replace(/^::ffff:/, '').padEnd(15);

/* lê e confere o snapshot como o Worker: tamanho (413), UTF-8/JSON válido e formato mínimo (400).
 * null = já respondeu o erro. */
function lerSnap(req, res) {
  return new Promise(resolve => {
    /* Grande demais: responde 413 só depois de receber o resto (descartando). Responder no meio do
     * envio faz o navegador ver "falha de rede" em vez do 413; acima de DESCARTE_MAX, corta. */
    const DESCARTE_MAX = 16 * 1024 * 1024;
    const partes = []; let n = 0, estourou = false, acabou = false;
    const cl = parseInt(req.headers['content-length'] || '0', 10);
    if (cl > DESCARTE_MAX) { json(res, { error: 'ensaio grande demais (máx. 1,5 MB)' }, 413, { Connection: 'close' }); req.destroy(); return resolve(null); }
    if (cl > SNAP_MAX) estourou = true;
    req.on('data', p => {
      n += p.length;
      if (n > DESCARTE_MAX) { acabou = true; req.destroy(); return resolve(null); }
      if (n > SNAP_MAX) { estourou = true; partes.length = 0; }
      if (!estourou) partes.push(p);
    });
    req.on('error', () => { if (!acabou) { acabou = true; resolve(null); } });
    req.on('end', () => {
      if (acabou) return;
      acabou = true;
      if (estourou) { json(res, { error: 'ensaio grande demais (máx. 1,5 MB)' }, 413); return resolve(null); }
      const buf = Buffer.concat(partes);
      if (!buf.length) { json(res, { error: 'corpo vazio' }, 400); return resolve(null); }
      let texto, obj;
      try { texto = new TextDecoder('utf-8', { fatal: true }).decode(buf); obj = JSON.parse(texto); }
      catch { json(res, { error: 'JSON inválido' }, 400); return resolve(null); }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !Array.isArray(obj.songs)) {
        json(res, { error: 'snapshot inválido (falta songs)' }, 400); return resolve(null);
      }
      resolve({ texto, obj });
    });
  });
}

module.exports = { Ensaios, CORS, json };
