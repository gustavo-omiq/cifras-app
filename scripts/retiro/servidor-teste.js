'use strict';
/* TESTE DE VIABILIDADE do "modo retiro" com o PC como servidor do ensaio.
 *
 * O app instalado no iPad vem de https (GitHub Pages); por isso o Safari não o deixa falar com
 * um servidor http da rede local. Este script prova a saída: o PC serve HTTPS/WSS com um
 * certificado assinado por uma autoridade própria (ver cert.js), instalada UMA vez no iPad.
 *
 *   porta 8080 (http)  — página com o passo a passo e o download do certificado da autoridade
 *   porta 8443 (https) — GET /ping (JSON, CORS livre) e WebSocket /ws (eco)
 *   porta 8444 (https) — PROVA: certificado de propósito proibido (também vale para example.com).
 *                        O aparelho TEM de recusar; se aceitar, a trava da autoridade não vale nele.
 *
 * Rodar com o Node do WINDOWS (no WSL os aparelhos da rede não alcançam):
 *   node scripts\retiro\servidor-teste.js
 * Sem dependências: só módulos embutidos do Node. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { criarCA, criarFolha, criarFolhaDeProva, ehIpPrivado, NOME_DE_PROVA } = require('./cert.js');

const PORTA_HTTP = 8080;
const PORTA_HTTPS = 8443;
const PORTA_PROVA = 8444;
const PAGINA_TESTE = 'https://gustavo-omiq.github.io/cifras-app/pc-teste.html';
const DADOS = path.join(__dirname, 'dados'); // fora do git; a chave da autoridade nunca é servida
const ARQ_CA = path.join(DADOS, 'ca.crt');
const ARQ_CHAVE = path.join(DADOS, 'ca.key');

/* ---------- rede ---------- */
const VIRTUAL = /vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|Loopback|Bluetooth/i;
/* Todos os IPv4 privados entram no certificado; os de placas virtuais (WSL, Hyper-V…) só não
 * são anunciados na tela, porque os aparelhos da rede não chegam neles. */
function ipsDaMaquina() {
  const todos = [], reais = [];
  for (const [placa, lista] of Object.entries(os.networkInterfaces())) {
    for (const a of lista || []) {
      if (a.family !== 'IPv4' || a.internal || !ehIpPrivado(a.address)) continue;
      todos.push(a.address);
      if (!VIRTUAL.test(placa) && !a.address.startsWith('169.254.')) reais.push(a.address);
    }
  }
  return { todos: [...new Set(todos)], reais: [...new Set(reais.length ? reais : todos)] };
}

/* ---------- certificados ---------- */
function carregarCA() {
  if (fs.existsSync(ARQ_CA) && fs.existsSync(ARQ_CHAVE)) {
    return { ca: { certPem: fs.readFileSync(ARQ_CA, 'utf8'), keyPem: fs.readFileSync(ARQ_CHAVE, 'utf8') }, nova: false };
  }
  fs.mkdirSync(DADOS, { recursive: true });
  const ca = criarCA();
  fs.writeFileSync(ARQ_CA, ca.certPem);
  /* A chave fica em texto puro. O modo 600 só vale em Linux/WSL: no Windows (NTFS) ele é ignorado
   * e quem tiver acesso a esta pasta lê a chave. A proteção de verdade é a autoridade ser travada
   * (só redes privadas, só servidor, 2 anos) e a pasta ficar fora do git. */
  fs.writeFileSync(ARQ_CHAVE, ca.keyPem, { mode: 0o600 });
  return { ca, nova: true };
}
const pemParaDer = pem => Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');

/* ---------- utilidades ---------- */
const hora = () => new Date().toLocaleTimeString('pt-BR');
const ipDe = soquete => String(soquete.remoteAddress || '?').replace(/^::ffff:/, '');
const registrar = (soquete, texto) => console.log(`${hora()}  ${ipDe(soquete).padEnd(15)}  ${texto}`);
/* rota sem `new URL`: um pedido como "GET //" faz o URL lançar e derrubaria o servidor */
const rotaDe = req => String(req.url || '').split(/[?#]/)[0];
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------- página de instalação (http) ---------- */
function paginaInstalacao(ip, impressaoDigital) {
  const link = `${PAGINA_TESTE}#${ip}`;
  return `<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Cifras: ligar o iPad ao PC</title>
<style>
:root { color-scheme: light dark; --bg:#f6f7f9; --card:#fff; --ink:#1b1c22; --muted:#5d6070; --acc:#3626ce; --bd:#dfe1e8; }
@media (prefers-color-scheme: dark) { :root { --bg:#111216; --card:#1c1d24; --ink:#ececf1; --muted:#a2a5b4; --acc:#a9a2ff; --bd:#30323d; } }
* { box-sizing: border-box; }
body { margin:0; font:16px/1.45 system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--ink); padding:16px 16px calc(24px + env(safe-area-inset-bottom)); max-width:640px; margin:0 auto; }
h1 { font-size:20px; margin:0 0 4px; } h2 { font-size:16px; margin:0 0 8px; }
.muted { color:var(--muted); font-size:14px; }
.card { background:var(--card); border:1px solid var(--bd); border-radius:14px; padding:14px; margin:12px 0; }
a.btn { display:inline-block; font-weight:600; border-radius:11px; padding:12px 16px; background:var(--acc); color:#fff; text-decoration:none; }
@media (prefers-color-scheme: dark) { a.btn { color:#111216; } }
ol { padding-left:22px; margin:8px 0; } li { margin:6px 0; }
code { font:13px ui-monospace,monospace; word-break:break-all; }
</style></head><body>
<h1>Cifras: ligar o iPad ao PC</h1>
<p class="muted">Teste do ensaio pela rede local. Este PC: <b>${esc(ip)}</b>. Faça os passos abaixo <b>uma vez</b> em cada iPad/iPhone, pelo Safari.</p>
<div class="card">
  <h2>Instalar o certificado</h2>
  <p><a class="btn" href="/ca.crt">Baixar o certificado</a></p>
  <ol>
    <li>Toque em “Baixar o certificado” e depois em <b>Permitir</b>.</li>
    <li>Abra os <b>Ajustes</b>: no topo aparece <b>“Perfil Baixado”</b>. Toque nele e em <b>Instalar</b> (pede o código do aparelho; confirme em “Instalar” de novo).</li>
    <li>Confira a impressão digital (quadro abaixo). Depois, ainda nos Ajustes: <b>Geral › Sobre › Ajustes de Confiança de Certificado</b> (é o último item da tela) e <b>ligue</b> a chave de “Cifras — ensaio local”.</li>
  </ol>
  <p class="muted">Não achou “Perfil Baixado”? Vá em Ajustes › Geral › VPN e Gerenciamento de Dispositivo. Se o download não abrir, tente o <a href="/ca.pem">formato alternativo</a>.</p>
  <p class="muted">Este certificado só vale para endereços de rede local (192.168.x, 10.x, 172.16–31.x): ele não consegue se passar por sites da internet.</p>
</div>
<div class="card">
  <h2>Confira antes de ligar a confiança</h2>
  <p>A impressão digital (SHA-256) que vale é a que aparece <b>na janela do servidor, no PC</b>. Antes de ligar a chave do passo 3, no iPad toque no perfil (em Ajustes › Geral › VPN e Gerenciamento de Dispositivo) › <b>Mais Detalhes</b> › no certificado, e compare as “Impressões Digitais SHA-256” com a do PC. Se for diferente, <b>não ligue a confiança</b> e remova o perfil.</p>
  <p class="muted">Esta página chega sem proteção (http), então o número abaixo serve só de apoio — confie no que está na tela do PC:<br><code>${esc(impressaoDigital)}</code></p>
</div>
<div class="card">
  <h2>Testar</h2>
  <p><a class="btn" href="${esc(link)}">Abrir a página de teste</a></p>
  <p class="muted">Abre <code>${esc(link)}</code> já com o endereço deste PC. O iPad precisa estar na mesma rede Wi-Fi do PC (e, para abrir a página de teste, com internet).</p>
</div>
</body></html>`;
}

/* ---------- WebSocket na mão (RFC 6455) ---------- */
const GUID_WS = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MENSAGEM = 1 << 20; // 1 MB: aqui só passam mensagens pequenas
const MAX_FRAGMENTOS = 1024;  // pedaços de uma mesma mensagem (quadros vazios não podem acumular sem fim)
const MAX_CONECTADOS = 64;    // uma banda tem meia dúzia de aparelhos; mais que isso é abuso
const conectados = new Set();

function quadro(opcode, dados = Buffer.alloc(0)) { // servidor → cliente: sem máscara
  const n = dados.length;
  let cab;
  if (n < 126) cab = Buffer.from([0x80 | opcode, n]);
  else if (n < 65536) { cab = Buffer.alloc(4); cab[0] = 0x80 | opcode; cab[1] = 126; cab.writeUInt16BE(n, 2); }
  else { cab = Buffer.alloc(10); cab[0] = 0x80 | opcode; cab[1] = 127; cab.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([cab, dados]);
}

function aceitarWebSocket(req, soquete) {
  const chave = req.headers['sec-websocket-key'];
  soquete.on('error', () => soquete.destroy());
  if (rotaDe(req) !== '/ws' || !chave || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
    registrar(soquete, `WS  pedido inválido (${String(req.url).slice(0, 60)})`);
    soquete.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return;
  }
  if (conectados.size >= MAX_CONECTADOS) {
    registrar(soquete, `WS  recusado: já há ${conectados.size} conectados`);
    soquete.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    return;
  }
  const aceite = crypto.createHash('sha1').update(chave + GUID_WS).digest('base64');
  soquete.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${aceite}\r\n\r\n`);
  soquete.setNoDelay(true);

  const cli = { soquete, vivo: true, fechando: false };
  conectados.add(cli);
  registrar(soquete, `WS  /ws conectou (${conectados.size} conectado(s)) · origem: ${req.headers.origin || '-'}`);
  const enviar = obj => { if (!soquete.destroyed) soquete.write(quadro(0x1, Buffer.from(JSON.stringify(obj)))); };
  const fechar = (codigo, motivo = '') => {
    if (cli.fechando) return;
    cli.fechando = true;
    const corpo = Buffer.alloc(2 + Buffer.byteLength(motivo)); corpo.writeUInt16BE(codigo, 0); corpo.write(motivo, 2);
    if (!soquete.destroyed) soquete.end(quadro(0x8, corpo));
    buf = Buffer.alloc(0); partes = []; tamPartes = 0;
    setTimeout(() => soquete.destroy(), 2000).unref(); // não espera para sempre o outro lado fechar
  };
  let buf = Buffer.alloc(0), partes = [], tamPartes = 0, tipoPartes = 0;
  enviar({ t: 'ola', n: conectados.size, agora: Date.now() });

  function aoReceber(opcode, dados) {
    if (opcode === 0x8) { fechar(1000); return; }                                                 // close
    if (opcode === 0x9) { soquete.write(quadro(0xA, dados)); return; }                            // ping → pong
    if (opcode === 0xA) { cli.vivo = true; return; }                                              // pong
    if (opcode === 0x2) { fechar(1003, 'so texto'); return; }
    if (opcode !== 0x1) { fechar(1002, 'opcode invalido'); return; }
    const texto = dados.toString('utf8');
    let msg; try { msg = JSON.parse(texto); } catch { msg = null; }
    if (msg && typeof msg === 'object' && !Array.isArray(msg)) enviar({ ...msg, t: 'eco', tOriginal: msg.t, agora: Date.now() });
    else enviar({ t: 'eco', texto, agora: Date.now() });
  }
  soquete.on('data', pedaco => {
    if (cli.fechando) return; // depois do close, o que chegar é descartado
    buf = buf.length ? Buffer.concat([buf, pedaco]) : pedaco;
    for (;;) {
      if (cli.fechando || buf.length < 2) return;
      const fin = !!(buf[0] & 0x80), opcode = buf[0] & 0x0f, mascarado = !!(buf[1] & 0x80);
      let n = buf[1] & 0x7f, pos = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); pos = 4; }
      else if (n === 127) {
        if (buf.length < 10) return;
        const grande = buf.readBigUInt64BE(2);
        if (grande > BigInt(MAX_MENSAGEM)) { fechar(1009, 'grande demais'); return; }
        n = Number(grande); pos = 10;
      }
      if ((buf[0] & 0x70) || !mascarado) { fechar(1002, 'quadro invalido'); return; } // cliente sempre mascara
      if (opcode >= 0x8 && (n > 125 || !fin)) { fechar(1002, 'controle invalido'); return; } // RFC 6455 §5.5
      if (n > MAX_MENSAGEM) { fechar(1009, 'grande demais'); return; }
      if (buf.length < pos + 4 + n) return; // quadro ainda incompleto
      const mascara = buf.subarray(pos, pos + 4);
      const dados = Buffer.from(buf.subarray(pos + 4, pos + 4 + n));
      for (let i = 0; i < n; i++) dados[i] ^= mascara[i & 3];
      buf = buf.subarray(pos + 4 + n);
      if (opcode >= 0x8) { aoReceber(opcode, dados); continue; }          // controle: nunca fragmenta
      if (opcode === 0 && !partes.length) { fechar(1002, 'continuacao sem inicio'); return; }
      if (opcode !== 0 && partes.length) { fechar(1002, 'mensagem nova no meio de outra'); return; }
      if (opcode !== 0) tipoPartes = opcode;                               // início de mensagem
      partes.push(dados); tamPartes += n;
      if (tamPartes > MAX_MENSAGEM || partes.length > MAX_FRAGMENTOS) { fechar(1009, 'grande demais'); return; }
      if (fin) { const tudo = partes.length === 1 ? partes[0] : Buffer.concat(partes); partes = []; tamPartes = 0; aoReceber(tipoPartes, tudo); }
    }
  });
  const sair = () => {
    if (!conectados.delete(cli)) return;
    registrar(soquete, `WS  /ws saiu (${conectados.size} conectado(s))`);
  };
  soquete.on('close', sair);
}
/* ping periódico: derruba quem sumiu sem avisar (aparelho que saiu do Wi-Fi) */
setInterval(() => {
  for (const cli of conectados) {
    if (!cli.vivo) { cli.soquete.destroy(); continue; }
    cli.vivo = false;
    if (!cli.soquete.destroyed) cli.soquete.write(quadro(0x9));
  }
}, 25000).unref();

/* ---------- servidores ---------- */
function iniciar() {
  let { todos, reais } = ipsDaMaquina();
  if (!todos.length) {
    console.error('Não achei nenhum IP de rede local neste PC. Conecte ao Wi-Fi/roteador e rode de novo.');
    process.exit(1);
  }
  const { ca, nova } = carregarCA();
  const caDer = pemParaDer(ca.certPem);
  const impressao = new crypto.X509Certificate(ca.certPem).fingerprint256;
  let folha = criarFolha(ca, [...reais, ...todos]); // refeita a cada início, para os IPs de agora
  let folhaProva = criarFolhaDeProva(ca, [...reais, ...todos]);
  let folhaDesde = Date.now();

  const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Private-Network': 'true', // Chrome: site público falando com rede local
    'Access-Control-Max-Age': '600',
    'Cache-Control': 'no-store',
  };

  const seguro = https.createServer({ cert: folha.certPem, key: folha.keyPem, minVersion: 'TLSv1.2' }, (req, res) => {
    const rota = rotaDe(req);
    registrar(req.socket, `${req.method} https ${rota.slice(0, 60)}`);
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
    if (req.method === 'GET' && rota === '/ping') {
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, agora: Date.now(), ips: reais }));
      return;
    }
    if (req.method === 'GET' && rota === '/') {
      res.writeHead(200, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Cifras: servidor de teste do ensaio local. Certificado aceito.\n');
      return;
    }
    res.writeHead(404, { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Não encontrado\n');
  });
  seguro.on('upgrade', aceitarWebSocket);
  seguro.on('clientError', (erro, soquete) => { if (!soquete.destroyed) soquete.destroy(); });
  seguro.on('tlsClientError', (erro, soquete) => {
    /* aparelho sem o certificado instalado/confiado derruba o TLS: é a falha mais comum do teste */
    registrar(soquete, `TLS recusado pelo aparelho (${erro.code || erro.message}): certificado ainda não instalado ou sem confiança ligada?`);
  });

  /* PROVA do nameConstraints: este certificado também diz valer para example.com, o que a
   * autoridade proíbe. Aparelho correto derruba o TLS e nenhum pedido chega aqui. */
  const prova = https.createServer({ cert: folhaProva.certPem, key: folhaProva.keyPem, minVersion: 'TLSv1.2' }, (req, res) => {
    console.log(`${hora()}  ${ipDe(req.socket).padEnd(15)}  *** ATENÇÃO: este aparelho ACEITOU o certificado proibido (${NOME_DE_PROVA}) na porta ${PORTA_PROVA}.`
      + ' Ele não aplica o limite da autoridade: não use este certificado nele (remova o perfil em Ajustes). ***');
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
    res.writeHead(200, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, prova: true, aviso: `certificado proibido (${NOME_DE_PROVA}) foi aceito` }));
  });
  prova.on('clientError', (erro, soquete) => { if (!soquete.destroyed) soquete.destroy(); });
  prova.on('upgrade', (req, soquete) => soquete.destroy());
  prova.on('tlsClientError', (erro, soquete) => {
    registrar(soquete, `prova ${PORTA_PROVA}: o aparelho RECUSOU o certificado proibido — é o esperado ✔`);
  });

  const simples = http.createServer((req, res) => {
    const rota = rotaDe(req);
    registrar(req.socket, `${req.method} http  ${rota.slice(0, 60)}`);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
    if (rota === '/ca.crt') { // DER: é o formato que o iOS reconhece como perfil de certificado
      res.writeHead(200, { 'Content-Type': 'application/x-x509-ca-cert', 'Content-Length': caDer.length, 'Content-Disposition': 'attachment; filename="cifras-ensaio-local.crt"', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : caDer);
      return;
    }
    if (rota === '/ca.pem') {
      res.writeHead(200, { 'Content-Type': 'application/x-pem-file', 'Content-Disposition': 'attachment; filename="cifras-ensaio-local.pem"', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : ca.certPem);
      return;
    }
    if (rota === '/') {
      /* o link de teste leva o IP pelo qual o aparelho chegou aqui (é o que ele enxerga) */
      const pedido = String(req.headers.host || '').replace(/:\d+$/, '');
      const ip = todos.includes(pedido) ? pedido : reais[0];
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : paginaInstalacao(ip, impressao));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Não encontrado\n');
  });

  simples.on('clientError', (erro, soquete) => { if (!soquete.destroyed) soquete.destroy(); });
  const aoFalhar = porta => erro => {
    if (erro.code === 'EADDRINUSE') {
      console.error(`\nA porta ${porta} já está em uso neste PC. Provavelmente este servidor já está aberto em outra janela`
        + ` (feche-a) ou outro programa usa a porta. Para descobrir quem: netstat -ano | findstr :${porta}`);
    } else if (erro.code === 'EACCES') {
      console.error(`\nO Windows não deixou abrir a porta ${porta} (${erro.message}).`);
    } else console.error(`\nErro ao abrir a porta ${porta}:`, erro.message);
    process.exit(1);
  };
  simples.on('error', aoFalhar(PORTA_HTTP));
  seguro.on('error', aoFalhar(PORTA_HTTPS));
  prova.on('error', aoFalhar(PORTA_PROVA));

  simples.listen(PORTA_HTTP, '0.0.0.0', () => seguro.listen(PORTA_HTTPS, '0.0.0.0', () => prova.listen(PORTA_PROVA, '0.0.0.0', () => {
    console.log('\nCifras — servidor de TESTE do ensaio pela rede local\n');
    console.log(nova ? `Autoridade de certificados CRIADA agora em ${DADOS}` : `Autoridade de certificados reaproveitada de ${DADOS}`);
    if (nova) console.log('  (autoridade nova: os aparelhos precisam instalar o certificado dela — passo 1)');
    const barra = '='.repeat(72);
    console.log(`\n${barra}\n  IMPRESSÃO DIGITAL (SHA-256) do certificado — confira no iPad, nos detalhes\n  do perfil, ANTES de ligar a confiança. A referência é ESTA tela:\n`);
    console.log(`  ${impressao.slice(0, 47)}\n  ${impressao.slice(48)}\n${barra}`);
    console.log(`\nIPs deste PC na rede: ${reais.join(', ')}`);
    if (todos.length > reais.length) console.log(`  (placas virtuais, também cobertas pelo certificado: ${todos.filter(i => !reais.includes(i)).join(', ')})`);
    console.log('\nNo iPad/iPhone, na MESMA rede Wi-Fi, pelo Safari:');
    for (const ip of reais) {
      console.log(`  1) instalar o certificado:  http://${ip}:${PORTA_HTTP}/`);
      console.log(`  2) testar:                  ${PAGINA_TESTE}#${ip}`);
    }
    console.log(`\nServiço seguro em https://${reais[0]}:${PORTA_HTTPS}/ping e wss://${reais[0]}:${PORTA_HTTPS}/ws`);
    console.log(`Prova do limite do certificado em https://${reais[0]}:${PORTA_PROVA}/ping (o aparelho deve RECUSAR).`);
    console.log('Se o Windows perguntar sobre o firewall, permita o Node.js (marque o tipo da rede em uso: privada e/ou pública).');
    console.log('Ctrl+C para parar. Conexões aparecem abaixo:\n');
  })));

  /* a rede mudou (outro Wi-Fi, IP novo)? refaz o certificado do servidor sem precisar reiniciar */
  setInterval(() => {
    const agora = ipsDaMaquina();
    const mudou = agora.todos.length && agora.todos.join() !== todos.join();
    const velha = Date.now() - folhaDesde > 20 * 24 * 60 * 60 * 1000; // a folha vale 30 dias
    if (!mudou && !velha) return;
    if (mudou) ({ todos, reais } = agora);
    folha = criarFolha(ca, [...reais, ...todos]);
    folhaProva = criarFolhaDeProva(ca, [...reais, ...todos]);
    folhaDesde = Date.now();
    seguro.setSecureContext({ cert: folha.certPem, key: folha.keyPem, minVersion: 'TLSv1.2' });
    prova.setSecureContext({ cert: folhaProva.certPem, key: folhaProva.keyPem, minVersion: 'TLSv1.2' });
    if (!mudou) { console.log(`${hora()}  certificado do servidor renovado`); return; }
    console.log(`${hora()}  rede mudou: IPs agora ${reais.join(', ')} — certificado do servidor refeito`);
    for (const ip of reais) console.log(`           testar: ${PAGINA_TESTE}#${ip}`);
  }, 10000).unref();
}

/* Servidor de ensaio não pode cair por causa de um pedido torto: registra e segue. */
process.on('uncaughtException', erro => console.error(`${hora()}  ERRO inesperado (o servidor continua): ${erro && erro.stack || erro}`));
process.on('unhandledRejection', erro => console.error(`${hora()}  ERRO inesperado (o servidor continua): ${erro && erro.stack || erro}`));

iniciar();
