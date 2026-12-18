/* Página da banda (ensaio.html): mostra o setlist compartilhado e acompanha o dono no modo ao vivo.
 * Standalone: não usa IndexedDB nem os dados do app; só localStorage (cópia do setlist, fonte, tela acesa).
 * Depende de cifra-core.js (cifraHtml, readAnchor, anchorScrollTop, escHtml). */
'use strict';
const $ = s => document.querySelector(s);
const DEF_W = 'https://cifras-sync.gutuler.workers.dev';
const LS = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

/* #<id>[&w=<url do Worker>] */
function parseHash() {
  const parts = location.hash.replace(/^#/, '').split('&');
  const id = (parts[0] || '').trim().toLowerCase();
  let w = DEF_W;
  for (const p of parts.slice(1)) {
    if (!p.startsWith('w=')) continue;
    try {
      const u = new URL(decodeURIComponent(p.slice(2)));
      if (u.protocol === 'https:' || u.protocol === 'http:') w = (u.origin + u.pathname).replace(/\/+$/, '');
    } catch {}
  }
  return { id: /^[a-z0-9]{4,40}$/.test(id) ? id : '', w };
}

const S = {
  ...parseHash(),
  setlist: null, rev: 0, savedAt: 0,
  live: { on: false, i: 0, end: false, line: 0, frac: 0 },
  view: 'msg', cur: -1,
  follow: true,       // acompanhar o dono quando o ao vivo estiver ligado
  ended: false, offline: false, wsOpen: false,
};
const box = $('#scroll'), pre = $('#pre');
let font = Math.min(28, Math.max(10, parseInt(LS.get('ensaio-font')) || 15));
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- snapshot ---------- */
/* o snapshot vem de fora: normaliza tudo pra string/número antes de exibir */
function cleanSetlist(x) {
  if (!x || typeof x !== 'object' || !Array.isArray(x.songs)) return null;
  return {
    name: String(x.name ?? '') || 'Ensaio',
    updatedAt: +x.updatedAt || 0,
    songs: x.songs.filter(s => s && typeof s === 'object').map(s => ({
      id: String(s.id ?? ''), title: String(s.title ?? '') || 'Sem título', artist: String(s.artist ?? ''),
      key: String(s.key ?? ''), shapeKey: String(s.shapeKey ?? ''),
      capo: Math.max(0, Math.min(24, parseInt(s.capo) || 0)),
      note: String(s.note ?? ''), content: String(s.content ?? ''),
      // parte 2 (opcionais: snapshot antigo não tem): vocalista da música e se já foi ensaiada
      singer: String(s.singer ?? '').trim().slice(0, 60), done: s.done === true,
    })),
  };
}
async function fetchSnap() {
  const r = await fetch(`${S.w}/ensaio/${S.id}`, { cache: 'no-store' });
  if (r.status === 404) return { gone: true };
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  const setlist = cleanSetlist(j?.setlist);
  if (!setlist) throw new Error('resposta inválida');
  return { rev: +j.rev || 0, setlist, live: j.live };
}
/* busca o snapshot; devolve false se falhou (rede) ou se o ensaio não existe mais */
let refreshing = null;
function refresh(first) {
  return refreshing ||= (async () => {
    try {
      const d = await fetchSnap();
      if (d.gone) { endEnsaio(S.setlist ? 'ended' : 'missing'); return false; }
      S.offline = false;
      const changed = !S.setlist || d.rev !== S.rev;
      S.rev = d.rev; S.savedAt = Date.now();
      LS.set('ensaio:' + S.id, JSON.stringify({ rev: d.rev, setlist: d.setlist, savedAt: S.savedAt }));
      if (changed) applySetlist(d.setlist, !first);
      if (d.live && !S.wsOpen) onLive(d.live); // sem socket, o GET é a única fonte do ao vivo
      return true;
    } catch {
      S.offline = true;
      if (!S.setlist && !S.ended) showMsg('error');
      return false;
    } finally { refreshing = null; netUI(); }
  })();
}
function loadCache() {
  try {
    const c = JSON.parse(LS.get('ensaio:' + S.id));
    const setlist = cleanSetlist(c?.setlist);
    if (!setlist) return;
    S.rev = +c.rev || 0; S.savedAt = +c.savedAt || 0;
    applySetlist(setlist, false);
  } catch {}
}
/* setlist novo: re-renderiza mantendo a música aberta (pelo id) e a posição */
function applySetlist(sl, notify) {
  const openId = S.view === 'song' ? S.setlist?.songs[S.cur]?.id : null;
  const a = S.view === 'song' ? readAnchor(box, pre) : null;
  S.setlist = sl;
  document.title = sl.name + ' — Ensaio';
  renderList();
  if (S.view === 'msg') showList();
  else if (S.view === 'song') {
    const i = sl.songs.findIndex(s => s.id === openId);
    if (i < 0) { showList(); toast('A música aberta saiu do setlist'); }
    else { S.cur = i; renderSong(); jumpTo(topFor(a)); }
  }
  if (notify) toast('Setlist atualizado');
  endUI(); // a próxima música (título, vocalista, tom) pode ter mudado
  if (S.live.on && S.follow) applyLive(true);
}

/* ---------- telas ---------- */
const MSGS = {
  missing: ['Ensaio não encontrado', 'O link pode estar incompleto, ou quem compartilhou já encerrou o ensaio.'],
  ended: ['O ensaio foi encerrado', 'Quem compartilhou parou de compartilhar este setlist.'],
  error: ['Sem conexão', 'Não deu pra carregar o ensaio. Confira a internet e tente de novo.', 'Tentar de novo'],
  noid: ['Link inválido', 'Este link de ensaio está incompleto. Peça o link de novo pra quem compartilhou.'],
};
function showMsg(kind) {
  const [h, p, b] = MSGS[kind];
  $('#msg').innerHTML = `<div><h1>${escHtml(h)}</h1><p>${escHtml(p)}</p>${b ? `<button class="btn" id="retry" type="button">${escHtml(b)}</button>` : ''}</div>`;
  $('#retry')?.addEventListener('click', () => { $('#msg').innerHTML = '<div><div class="spin" aria-hidden="true"></div><h1>Carregando o ensaio…</h1></div>'; start(); });
  setView('msg');
}
function setView(v) {
  S.view = v;
  $('#msg').hidden = v !== 'msg';
  $('#listView').hidden = v !== 'list';
  $('#songView').hidden = v !== 'song';
  document.body.dataset.view = v;
  liveUI(); netUI(); endUI();
}
const MIC = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/></svg>';
const CHECK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
function keyPills(s, cls = '') {
  let h = s.singer ? `<span class="pill sing ${cls}" title="Vocalista">${MIC}<span class="sr">Vocalista: </span>${escHtml(s.singer)}</span> ` : '';
  // o nome do tom fica fora da caixa alta da pill: "Dm" virava "DM" (parecia maior)
  h += s.key ? `<span class="pill acc ${cls}">Tom <span class="kn">${escHtml(s.key)}</span></span>` : '';
  if (s.capo) h += ` <span class="pill ${cls}">Capo ${s.capo}${s.shapeKey && s.shapeKey !== s.key ? ` · forma <span class="kn">${escHtml(s.shapeKey)}</span>` : ''}</span>`;
  return h;
}
function renderList() {
  const sl = S.setlist, n = sl.songs.length;
  $('#lname').textContent = sl.name;
  const done = sl.songs.filter(s => s.done).length;
  $('#lcount').textContent = n === 1 ? '1 música' : `${n} músicas`;
  $('#ldone').textContent = `${done}/${n} ensaiada${done === 1 ? '' : 's'}`;
  $('#ldone').hidden = !done; // só aparece depois que o dono marcar alguma
  $('#songs').innerHTML = n ? sl.songs.map((s, i) => `<li><button class="item${s.done ? ' done' : ''}" type="button" data-i="${i}">
    <span class="num" aria-hidden="true">${i + 1}${s.done ? `<span class="ok">${CHECK}</span>` : ''}</span>
    <span class="info"><span class="t">${escHtml(s.title)}${s.done ? '<span class="sr"> (ensaiada)</span>' : ''}</span>${s.artist ? `<span class="a">${escHtml(s.artist)}</span>` : ''}
    ${s.note ? `<span class="pnote">${escHtml(s.note)}</span>` : ''}</span>
    <span class="meta">${keyPills(s)}</span></button></li>`).join('')
    : '<li class="pnote">O setlist está vazio por enquanto.</li>';
  listLiveUI();
}
function listLiveUI() {
  document.querySelectorAll('#songs .item').forEach(b => {
    const now = S.live.on && +b.dataset.i === S.live.i;
    b.classList.toggle('now', now);
    b.setAttribute('aria-current', now ? 'true' : 'false');
  });
}
function showList() {
  setView('list');
}
/* colunas de texto que cabem com a fonte atual (mesma conta do viewerCols do app) */
let lastCols = 0;
function cols() {
  if (!box.clientWidth) return Infinity;
  const probe = document.createElement('span');
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;font-family:var(--font-mono)';
  probe.style.fontSize = font + 'px';
  probe.textContent = 'M'.repeat(40);
  document.body.appendChild(probe);
  const cw = (probe.getBoundingClientRect().width / 40) || font * 0.6;
  probe.remove();
  const cs = getComputedStyle(pre);
  const w = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  return Math.max(16, Math.floor(w / cw));
}
function renderSong() {
  const sl = S.setlist, s = sl.songs[S.cur];
  $('#st').textContent = s.title;
  $('#sa').textContent = s.artist;
  $('#skey').innerHTML = keyPills(s);
  $('#snote').textContent = s.note;
  $('#snote').hidden = !s.note;
  $('#fval').textContent = font;
  pre.style.fontSize = font + 'px';
  lastCols = cols();
  pre.innerHTML = cifraHtml(s.content, lastCols);
  $('#pos').textContent = `${S.cur + 1} / ${sl.songs.length}`;
  $('#prev').disabled = S.cur <= 0;
  $('#next').disabled = S.cur >= sl.songs.length - 1;
  liveUI();
}
function openSong(i) {
  if (!S.setlist || i < 0 || i >= S.setlist.songs.length) return;
  const fromList = S.view !== 'song';
  S.cur = i;
  setView('song'); // antes de renderizar: a quebra precisa da largura real
  if (fromList && !history.state?.song) history.pushState({ song: 1 }, '');
  renderSong();
  jumpTo(0);
  wakeOn();
}
/* re-render (fonte, rotação) mantendo a posição */
function rerender() {
  if (S.view !== 'song') return;
  const a = readAnchor(box, pre);
  renderSong();
  if (S.live.on && S.follow) applyLive(true);
  else jumpTo(topFor(a));
}

/* ---------- rolagem: programática (seguir) x do usuário ---------- */
function topFor(a) {
  if (!a || (!a.line && !a.frac)) return 0; // topo: ignora o respiro do <pre>
  return anchorScrollTop(box, pre, a);
}
let animTarget = 0, animY = 0, animRaf = 0, animLast = 0, lastSet = -1;
function setScroll(y) { box.scrollTop = y; lastSet = box.scrollTop; }
function stopAnim() { cancelAnimationFrame(animRaf); animRaf = 0; }
function clampY(y) { return Math.max(0, Math.min(box.scrollHeight - box.clientHeight, y)); }
function jumpTo(y) { stopAnim(); animY = clampY(y); setScroll(animY); }
/* aproximação exponencial até o alvo; o alvo pode mudar no meio (o dono manda até 4/s) */
function glideTo(y) {
  y = clampY(y);
  if (reduceMotion || Math.abs(y - box.scrollTop) > box.clientHeight * 1.5) return jumpTo(y); // salto grande: direto
  animTarget = y;
  if (animRaf) return;
  animY = box.scrollTop; animLast = performance.now();
  animRaf = requestAnimationFrame(step);
}
function step(t) {
  const dt = Math.min(64, t - animLast); animLast = t;
  const d = animTarget - animY;
  if (Math.abs(d) < 0.5) { setScroll(animTarget); animRaf = 0; return; }
  animY += d * (1 - Math.exp(-dt / 160));
  setScroll(animY);
  animRaf = requestAnimationFrame(step);
}
/* o evento scroll sozinho não diz quem rolou: só conta como do usuário se houver toque/mouse
 * em andamento (ou logo depois, na inércia) e a posição não for a que nós mesmos pusemos */
let touching = false, touchUntil = 0;
const press = () => { touching = true; };
const release = () => { touching = false; touchUntil = performance.now() + 800; };
box.addEventListener('touchstart', press, { passive: true });
box.addEventListener('touchend', release, { passive: true });
box.addEventListener('touchcancel', release, { passive: true });
box.addEventListener('pointerdown', e => { if (e.pointerType !== 'touch') press(); });
window.addEventListener('pointerup', e => { if (e.pointerType !== 'touch' && touching) release(); });
box.addEventListener('wheel', () => userTook(), { passive: true });
box.addEventListener('scroll', () => {
  if (Math.abs(box.scrollTop - lastSet) < 2) return; // fomos nós
  if (touching || performance.now() < touchUntil) userTook();
}, { passive: true });
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);
document.addEventListener('keydown', e => {
  if (S.view !== 'song') return;
  if (SCROLL_KEYS.has(e.key) && !e.target.closest('button')) userTook();
  else if (e.key === 'ArrowRight' && !e.target.closest('button')) { userTook(); openSong(S.cur + 1); }
  else if (e.key === 'ArrowLeft' && !e.target.closest('button')) { userTook(); openSong(S.cur - 1); }
});
/* o músico assumiu (rolou ou trocou de música): para de seguir */
function userTook() {
  if (!S.live.on || !S.follow) return;
  S.follow = false;
  stopAnim();
  liveUI();
}

/* ---------- ao vivo ---------- */
function onLive(l) {
  const was = S.live.on, prevI = S.live.i;
  S.live = { on: !!l?.on, i: Math.max(0, parseInt(l?.i) || 0), end: !!l?.end, line: Math.max(0, parseInt(l?.line) || 0), frac: Math.min(1, Math.max(0, +l?.frac || 0)) };
  if (S.live.on && !was) S.follow = true; // cada ao vivo novo começa seguindo
  // quem conduz trocou de música: todos vão junto, mesmo quem tinha soltado para rolar sozinho
  // (o "Soltar" vale só dentro da música atual)
  const jump = S.live.on && was && S.live.i !== prevI;
  if (jump) S.follow = true;
  liveUI(); listLiveUI(); endUI();
  if (S.live.on && S.follow) applyLive(jump);
}
function applyLive(forceJump) {
  const L = S.live;
  if (!L.on || !S.follow || !S.setlist || L.i >= S.setlist.songs.length) return;
  if (S.view !== 'song' || S.cur !== L.i) { openSong(L.i); forceJump = true; }
  const y = topFor(L);
  forceJump ? jumpTo(y) : glideTo(y);
}
function liveUI() {
  const bar = $('#livebar'), L = S.live;
  bar.hidden = !L.on || S.ended || S.view === 'msg';
  if (bar.hidden) return;
  const s = S.setlist?.songs[L.i];
  bar.classList.toggle('stale', !S.wsOpen);
  $('#livetxt').textContent = (S.wsOpen ? 'Ao vivo' : 'Ao vivo · reconectando…') + (s ? ` · ${L.i + 1}. ${s.title}` : '');
  const fb = $('#followBtn');
  fb.textContent = S.follow ? 'Soltar' : 'Voltar ao ao vivo';
  fb.classList.toggle('ghost', S.follow);
  fb.setAttribute('aria-label', S.follow ? 'Parar de seguir o ao vivo' : 'Voltar a seguir o ao vivo');
}
/* "Fim · Próxima: …": o dono finalizou a música i. É só um aviso: aparece mesmo com o "Seguir"
 * desligado e não mexe na rolagem. Some quando end volta a false, quando i muda ou no ×. */
let endShown = '', endClosed = '';
function endUI() {
  const el = $('#endbar'), L = S.live, songs = S.setlist?.songs;
  const on = L.on && L.end && !S.ended && S.view !== 'msg' && !!songs && L.i < songs.length;
  const id = on ? L.i + ':' + songs[L.i].id : '';
  if (endClosed && endClosed !== id) endClosed = ''; // outro "fim" (ou fim desfeito): o × não vale mais
  const show = on && endClosed !== id;
  if (!show) {
    endShown = '';
    el.hidden = true; document.body.classList.remove('ending');
    return;
  }
  const nx = songs[L.i + 1];
  const sub = nx ? [nx.singer, nx.key && 'Tom ' + nx.key].filter(Boolean).join(' · ') : '';
  $('#endtxt').innerHTML = nx
    ? `<span class="ek">Fim<span class="sr"> da música ${L.i + 1}</span> · Próxima</span>`
      + `<span class="et">${L.i + 2}. ${escHtml(nx.title)}</span>`
      + (sub ? `<span class="es">${nx.singer ? MIC : ''}${escHtml(sub)}</span>` : '')
    : '<span class="et">Fim do setlist</span>';
  if (endShown !== id) { // entrada nova: reinicia a animação
    el.hidden = true; void el.offsetWidth; el.hidden = false;
    endShown = id;
  }
  document.body.classList.add('ending');
  document.body.style.setProperty('--endh', el.offsetHeight + 'px');
}
$('#endclose').addEventListener('click', () => { endClosed = endShown; endUI(); });

$('#followBtn').addEventListener('click', () => {
  S.follow = !S.follow;
  if (S.follow) applyLive(true); else stopAnim();
  liveUI();
});

/* ---------- WebSocket ---------- */
let ws = null, wsTry = 0, wsTimer = 0, pingTimer = 0;
function connect() {
  if (S.ended || ws || !S.id) return;
  clearTimeout(wsTimer);
  const url = S.w.replace(/^http/, 'ws') + `/ensaio/${S.id}/ws`;
  let sock;
  try { sock = new WebSocket(url); } catch { return retry(); }
  ws = sock;
  sock.onopen = () => {
    wsTry = 0; S.wsOpen = true;
    clearInterval(pingTimer);
    pingTimer = setInterval(() => { try { sock.send(JSON.stringify({ t: 'ping' })); } catch {} }, 30000);
    liveUI();
  };
  sock.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch { return; } handle(m); };
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null; S.wsOpen = false; clearInterval(pingTimer);
    liveUI();
    if (!S.ended) retry();
  };
  sock.onerror = () => {}; // o close vem em seguida
}
/* backoff com variação; antes de reconectar, confere o snapshot (pega edições perdidas e o 404).
 * Servido pelo PC da rede (w em http, modo retiro): teto de 8 s — rede local, sem custo, e o
 * servidor do PC pode só ter reiniciado. */
const RETRY_MAX = S.w.startsWith('http:') ? 8000 : 30000;
function retry() {
  clearTimeout(wsTimer);
  const d = Math.min(RETRY_MAX, 1000 * 2 ** wsTry++) * (0.7 + Math.random() * 0.6);
  wsTimer = setTimeout(async () => { await refresh(); if (!S.ended) connect(); }, d);
}
function handle(m) {
  if (!m || typeof m !== 'object') return;
  if (m.t === 'hello') {
    if (+m.rev && +m.rev !== S.rev) refresh();
    onLive(m.live || { on: false });
  } else if (m.t === 'live') onLive(m.live);
  else if (m.t === 'setlist') { if (+m.rev !== S.rev) refresh(); }
  else if (m.t === 'ended') endEnsaio('ended');
}
function endEnsaio(kind) {
  S.ended = true;
  LS.del('ensaio:' + S.id);
  clearTimeout(wsTimer); clearInterval(pingTimer); stopAnim();
  const w = ws; ws = null; S.wsOpen = false;
  try { w?.close(); } catch {}
  wakeOff();
  showMsg(kind);
}
function netUI() {
  const el = $('#net');
  el.hidden = !(S.offline && S.setlist && !S.ended && S.view !== 'msg');
  if (!el.hidden) {
    const t = S.savedAt ? new Date(S.savedAt).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
    el.textContent = `Sem conexão. Mostrando a cópia salva${t ? ` (${t})` : ''}.`;
  }
}

/* ---------- tela acesa ---------- */
let wl = null;
const wakePref = () => LS.get('ensaio-wake') !== '0';
async function wakeOn() {
  if (!wakePref() || S.ended || document.visibilityState !== 'visible' || !navigator.wakeLock) return wakeUI();
  if (!wl || wl.released) {
    try { wl = await navigator.wakeLock.request('screen'); wl.addEventListener('release', wakeUI); } catch { wl = null; }
  }
  wakeUI();
}
function wakeOff() { try { wl?.release(); } catch {} wl = null; wakeUI(); }
function wakeUI() {
  const b = $('#wake');
  b.hidden = !('wakeLock' in navigator);
  b.setAttribute('aria-pressed', String(!!wl && !wl.released));
}
$('#wake').addEventListener('click', () => {
  const on = !(wl && !wl.released);
  LS.set('ensaio-wake', on ? '1' : '0');
  on ? wakeOn() : wakeOff();
  toast(on ? 'A tela vai ficar acesa' : 'A tela pode apagar');
});

/* ---------- controles ---------- */
$('#songs').addEventListener('click', e => {
  const b = e.target.closest('.item'); if (!b) return;
  if (S.live.on && S.follow && +b.dataset.i !== S.live.i) userTook();
  openSong(+b.dataset.i);
  if (S.live.on && S.follow) applyLive(true); // tocou na música do ao vivo: já entra na posição
});
$('#prev').addEventListener('click', () => { userTook(); openSong(S.cur - 1); });
$('#next').addEventListener('click', () => { userTook(); openSong(S.cur + 1); });
$('#back').addEventListener('click', () => { history.state?.song ? history.back() : (userTook(), showList()); });
window.addEventListener('popstate', () => { if (S.view === 'song') { userTook(); showList(); } });
function setFont(f) {
  font = Math.min(28, Math.max(10, f));
  LS.set('ensaio-font', String(font));
  rerender();
}
$('#fminus').addEventListener('click', () => setFont(font - 1));
$('#fplus').addEventListener('click', () => setFont(font + 1));
let resizeT = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeT);
  endUI(); // a altura do aviso de fim muda com a largura
  resizeT = setTimeout(() => { if (S.view === 'song' && cols() !== lastCols) rerender(); }, 150);
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || S.ended) return;
  if (S.view === 'song') wakeOn();
  if (!ws) { wsTry = 0; refresh().then(() => connect()); }
});
window.addEventListener('online', () => { if (!ws && !S.ended) { wsTry = 0; refresh().then(() => connect()); } });
window.addEventListener('hashchange', () => location.reload());
let toastT = 0;
function toast(t) {
  const el = $('#toast');
  el.textContent = t; el.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), 2600);
}

/* ---------- início ---------- */
async function start() {
  if (!S.id) return showMsg('noid');
  if (!S.setlist) loadCache(); // abre na hora com a última cópia, mesmo com a rede ruim
  await refresh(true);
  if (!S.ended) connect();
}
history.replaceState(null, ''); // recarregar com estado "song" deixaria o voltar preso
wakeUI();
start();
