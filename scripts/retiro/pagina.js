'use strict';
/* Página do PC (http://<ip>:8080/): instalar o certificado no aparelho de quem conduz e
 * mostrar os ensaios abertos com o link e o QR code da banda (dá para projetar a tela do PC).
 * A lista se atualiza sozinha lendo /pc/estado.json; o QR é desenhado no navegador por
 * /vendor/qrcode.js (o mesmo do app). */
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function paginaDoPc({ ip, portaHttp, portaHttps, impressao, abrirCertificado, qrApp }) {
  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Cifras: ensaio pelo PC</title>
<style>
:root { color-scheme: light dark; --bg:#f6f7f9; --card:#fff; --ink:#1b1c22; --muted:#5d6070; --acc:#3626ce; --bd:#dfe1e8; --ok:#1d7a3a; }
@media (prefers-color-scheme: dark) { :root { --bg:#111216; --card:#1c1d24; --ink:#ececf1; --muted:#a2a5b4; --acc:#a9a2ff; --bd:#30323d; --ok:#5fd38a; } }
* { box-sizing: border-box; }
body { margin:0 auto; font:16px/1.45 system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--ink); padding:16px 16px calc(24px + env(safe-area-inset-bottom)); max-width:760px; }
h1 { font-size:21px; margin:0 0 4px; } h2 { font-size:17px; margin:0 0 8px; }
.muted { color:var(--muted); font-size:14px; }
.card { background:var(--card); border:1px solid var(--bd); border-radius:14px; padding:14px; margin:12px 0; }
a.btn { display:inline-block; font-weight:600; border-radius:11px; padding:12px 16px; background:var(--acc); color:#fff; text-decoration:none; margin:2px 6px 2px 0; }
@media (prefers-color-scheme: dark) { a.btn { color:#111216; } }
ol { padding-left:22px; margin:8px 0; } li { margin:6px 0; }
code { font:13px ui-monospace,monospace; word-break:break-all; }
.ens { display:flex; gap:16px; flex-wrap:wrap; align-items:center; border-top:1px solid var(--bd); padding-top:12px; margin-top:12px; }
.ens:first-of-type { border-top:0; margin-top:0; padding-top:0; }
.qr { background:#fff; padding:10px; border-radius:10px; width:240px; height:240px; flex:none; }
.qr svg { width:100%; height:100%; display:block; }
.info { flex:1; min-width:220px; }
.qrapp { background:#fff; padding:12px; border-radius:12px; width:min(320px, 100%); aspect-ratio:1; }
.qrapp svg { width:100%; height:100%; display:block; }
.endereco { font:700 30px/1.2 ui-monospace,monospace; margin:8px 0 4px; word-break:break-all; }
.nome { font-size:19px; font-weight:700; margin:0 0 4px; }
.vivo { color:var(--ok); font-weight:700; }
details summary { cursor:pointer; font-weight:600; }
</style></head><body>
<h1>Cifras: ensaio pelo PC</h1>
<p class="muted">Este PC: <b>${esc(ip)}</b>. Os aparelhos precisam estar no <b>mesmo Wi-Fi</b> deste PC (não precisa de internet).</p>

<div class="card">
  <h2>Para o app de quem conduz</h2>
  <p>No app: playlist › <b>Compartilhar ensaio</b> › <b>Pelo PC da rede</b> › <b>Ler QR do PC</b>, e aponte a câmera para este código. Ou digite o endereço:</p>
  <div class="qrapp">${qrApp || ''}</div>
  <p class="endereco">${esc(ip)}${portaHttps === 8443 ? '' : ':' + esc(portaHttps)}</p>
  <p class="muted">Antes, o certificado precisa estar instalado e com a confiança ligada nesse aparelho (veja abaixo).</p>
</div>

<div class="card">
  <h2>Ensaios abertos neste PC</h2>
  <div id="lista"><p class="muted">Carregando…</p></div>
  <p class="muted">A banda lê o QR code com a câmera do celular (ou abre o link). Não precisa instalar nada.</p>
</div>

<div class="card">
  <details${abrirCertificado ? ' open' : ''}>
  <summary>Instalar o certificado (só no aparelho de quem conduz)</summary>
  <p class="muted">O app instalado precisa de uma conexão segura com este PC. Faça isto <b>uma vez</b> no iPad/iPhone de quem conduz, pelo Safari. A banda <b>não</b> precisa.</p>
  <p><a class="btn" href="/ca.crt">Baixar o certificado</a></p>
  <ol>
    <li>Toque em “Baixar o certificado” e depois em <b>Permitir</b>.</li>
    <li>Abra os <b>Ajustes</b>: no topo aparece <b>“Perfil Baixado”</b>. Toque nele e em <b>Instalar</b> (pede o código do aparelho; confirme em “Instalar” de novo).</li>
    <li><b>Não pule este passo:</b> ainda nos Ajustes, vá em <b>Geral › Sobre › Ajustes de Confiança de Certificado</b> (é o último item da tela) e <b>LIGUE a chave</b> de “Cifras — ensaio local”. Sem isso o app não acha o PC.</li>
    <li>Para conferir: abra <code>https://${esc(ip)}:${portaHttps}/</code> no Safari. Se abrir sem aviso de segurança, está pronto.</li>
  </ol>
  <p class="muted">Não achou “Perfil Baixado”? Vá em Ajustes › Geral › VPN e Gerenciamento de Dispositivo. Se o download não abrir, tente o <a href="/ca.pem">formato alternativo</a>.
  Este certificado só vale para endereços de rede local (192.168.x, 10.x, 172.16–31.x): ele não consegue se passar por sites da internet.</p>
  <p><b>Confira antes de ligar a confiança:</b> a impressão digital (SHA-256) que vale é a que aparece <b>na janela do servidor, no PC</b>. No iPad: Ajustes › Geral › VPN e Gerenciamento de Dispositivo › o perfil › Mais Detalhes › o certificado › “Impressões Digitais SHA-256”. Se for diferente da janela do PC, <b>não ligue a confiança</b> e remova o perfil.</p>
  <p class="muted">Esta página chega sem proteção (http), então o número abaixo serve só de apoio — confie no que está na tela do PC:<br><code>${esc(impressao)}</code></p>
  <p class="muted">No app, em “Compartilhar ensaio” › “Pelo PC da rede”, o endereço deste PC é <b>${esc(ip)}</b>${portaHttps === 8443 ? '' : `:${portaHttps}`}.</p>
  </details>
</div>

<script src="/vendor/qrcode.js"></script>
<script>
const IP = ${JSON.stringify(ip)}, PORTA = ${JSON.stringify(portaHttp)};
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const linkBanda = id => 'http://' + IP + ':' + PORTA + '/ensaio.html#' + id + '&w=' + encodeURIComponent('http://' + IP + ':' + PORTA);
function qrSvg(texto) {
  try { const q = qrcode(0, 'M'); q.addData(texto); q.make(); return q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); }
  catch { return ''; }
}
let ultimo = '';
async function atualizar() {
  let d;
  try { d = await (await fetch('/pc/estado.json', { cache: 'no-store' })).json(); }
  catch { document.getElementById('lista').innerHTML = '<p class="muted">Sem resposta do PC. O servidor está aberto?</p>'; ultimo = ''; return; }
  const chave = JSON.stringify(d.ensaios);
  if (chave === ultimo) return;
  ultimo = chave;
  const el = document.getElementById('lista');
  if (!d.ensaios.length) { el.innerHTML = '<p class="muted">Nenhum ensaio ainda. No app de quem conduz: playlist › Compartilhar ensaio › “Pelo PC da rede”.</p>'; return; }
  el.innerHTML = d.ensaios.map(e => {
    const link = linkBanda(e.id);
    return '<div class="ens"><div class="qr">' + qrSvg(link) + '</div><div class="info">'
      + '<p class="nome">' + esc(e.nome || 'Ensaio') + '</p>'
      + '<p>' + e.musicas + (e.musicas === 1 ? ' música' : ' músicas') + ' · '
      + (e.aoVivo ? '<span class="vivo">ao vivo</span>' : 'ao vivo desligado') + '<br>'
      + e.conectados + (e.conectados === 1 ? ' aparelho da banda conectado' : ' aparelhos da banda conectados')
      + (e.dono ? ' · quem conduz está conectado' : '') + '</p>'
      + '<p><a class="btn" href="' + esc(link) + '">Abrir como banda</a></p>'
      + '<p class="muted"><code>' + esc(link) + '</code></p></div></div>';
  }).join('');
}
atualizar();
setInterval(atualizar, 4000);
</script>
</body></html>`;
}

module.exports = { paginaDoPc };
