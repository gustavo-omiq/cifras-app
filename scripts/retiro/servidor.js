'use strict';
/* MODO RETIRO — ensaio pelo PC da rede, sem internet.
 *
 * O PC (ligado no roteador) faz o papel do Worker da Cloudflare: mesmo contrato do ensaio
 * (ver ensaios.js), em duas portas com a mesma API:
 *   8080 (http)  — a banda: página do ensaio (ensaio.html), WebSocket ws:// e a página do PC (/)
 *                  com o certificado e os QR codes dos ensaios abertos
 *   8443 (https) — o app de quem conduz (vem de https, então precisa de https/wss); certificado
 *                  assinado pela autoridade local de dados/ca.crt (ver cert.js)
 *
 * Rodar com o Node do WINDOWS (no WSL os aparelhos da rede não alcançam) — ou com dois cliques
 * em "Iniciar ensaio no PC.cmd":
 *   node scripts\retiro\servidor.js [--http 8080] [--https 8443] [--ensaios <pasta>] [--sem-navegador]
 * (também valem as variáveis RETIRO_PORTA_HTTP, RETIRO_PORTA_HTTPS, RETIRO_ENSAIOS e RETIRO_SEM_NAVEGADOR=1)
 * Ao subir no Windows, abre a página do PC no navegador (menos com --sem-navegador).
 * Sem dependências: só módulos embutidos do Node. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { criarCA, criarFolha, ehIpPrivado } = require('./cert.js');
const { Ensaios, CORS, json } = require('./ensaios.js');
const WS = require('./ws.js');
const { paginaDoPc } = require('./pagina.js');
const { linkDoPc, qrTexto, qrSvg } = require('./qr.js');

/* ---------- configuração ---------- */
function opcao(nome, variavel, padrao) {
  const i = process.argv.indexOf(`--${nome}`);
  if (i > 0 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env[variavel] || padrao;
}
function porta(texto, nome) {
  const n = Number(texto);
  if (!Number.isInteger(n) || n < 1 || n > 65535) { console.error(`Porta ${nome} inválida: ${texto}`); process.exit(1); }
  return n;
}
const PORTA_HTTP = porta(opcao('http', 'RETIRO_PORTA_HTTP', '8080'), 'http');
const PORTA_HTTPS = porta(opcao('https', 'RETIRO_PORTA_HTTPS', '8443'), 'https');
const DADOS = path.join(__dirname, 'dados'); // fora do git; a chave da autoridade nunca é servida
const PASTA_ENSAIOS = path.resolve(opcao('ensaios', 'RETIRO_ENSAIOS', path.join(DADOS, 'ensaios')));
const ARQ_CA = path.join(DADOS, 'ca.crt');
const ARQ_CHAVE = path.join(DADOS, 'ca.key');
const SEM_NAVEGADOR = process.argv.includes('--sem-navegador') || process.env.RETIRO_SEM_NAVEGADOR === '1';
const RAIZ = path.join(__dirname, '..', '..'); // raiz do repositório (ensaio.html, ensaio.js…)
const INSTANCIA = crypto.randomBytes(6).toString('hex'); // distingue este processo de outro na mesma porta

/* SÓ estes arquivos do repositório são servidos (nada de caminho arbitrário) */
const ESTATICOS = {
  '/ensaio.html': ['ensaio.html', 'text/html; charset=utf-8'],
  '/ensaio.js': ['ensaio.js', 'text/javascript; charset=utf-8'],
  '/cifra-core.js': ['cifra-core.js', 'text/javascript; charset=utf-8'],
  '/vendor/qrcode.js': ['vendor/qrcode.js', 'text/javascript; charset=utf-8'],
  '/icon-180.png': ['icon-180.png', 'image/png'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
};

/* ---------- rede ---------- */
const VIRTUAL = /vEthernet|WSL|Hyper-V|Docker|VirtualBox|VMware|Loopback|Bluetooth|^docker|^br-|^veth/i;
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
  /* A chave fica em texto puro. O modo 600 só vale em Linux/WSL: no Windows (NTFS) ele é ignorado.
   * A proteção de verdade é a autoridade ser travada (só redes privadas, só servidor, 2 anos) e a
   * pasta ficar fora do git. */
  fs.writeFileSync(ARQ_CHAVE, ca.keyPem, { mode: 0o600 });
  return { ca, nova: true };
}
const pemParaDer = pem => Buffer.from(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64');

/* ---------- utilidades ---------- */
const hora = () => new Date().toLocaleTimeString('pt-BR');
const log = texto => console.log(`${hora()}  ${texto}`);
const ipDe = soquete => String(soquete.remoteAddress || '?').replace(/^::ffff:/, '');
/* rota sem `new URL`: um pedido como "GET //" faz o URL lançar e derrubaria o servidor */
function partir(req) {
  const u = String(req.url || '');
  const q = u.indexOf('?');
  const rota = (q < 0 ? u : u.slice(0, q)).split('#')[0];
  return { rota, query: q < 0 ? '' : u.slice(q + 1).split('#')[0] };
}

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
  let folhaDesde = Date.now();
  const ensaios = new Ensaios(PASTA_ENSAIOS, log);

  /* quem pode CRIAR ensaio: o app publicado, desenvolvimento local e as páginas deste PC */
  const okOrigin = origin => origin === 'https://gustavo-omiq.github.io'
    || /^http:\/\/localhost(:\d+)?$/.test(origin)
    || /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin)
    || todos.some(ip => origin === `http://${ip}:${PORTA_HTTP}` || origin === `https://${ip}:${PORTA_HTTPS}`);
  /* o IP pelo qual o aparelho chegou aqui (é o que ele enxerga); Host forjado cai no IP principal */
  const ipDoPedido = req => { const h = String(req.headers.host || '').replace(/:\d+$/, ''); return todos.includes(h) ? h : reais[0]; };

  async function atender(req, res) {
    const { rota } = partir(req);
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
    if (rota === '/ensaio' || rota.startsWith('/ensaio/')) return ensaios.http(req, res, rota, okOrigin);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Método não suportado\n'); return; }
    const corpo = (status, tipo, dados, extra = {}) => {
      res.writeHead(status, { 'Content-Type': tipo, 'Content-Length': Buffer.byteLength(dados), ...extra });
      res.end(req.method === 'HEAD' ? undefined : dados);
    };
    if (rota === '/') {
      const lista = ensaios.listar();
      return corpo(200, 'text/html; charset=utf-8', paginaDoPc({ ip: ipDoPedido(req), portaHttp: PORTA_HTTP, portaHttps: PORTA_HTTPS,
        impressao, abrirCertificado: !lista.length, qrApp: qrSvg(linkDoPc(ipDoPedido(req), PORTA_HTTPS)) }), { 'Cache-Control': 'no-store' });
    }
    if (rota === '/pc/estado.json') return corpo(200, 'application/json', JSON.stringify({ ensaios: ensaios.listar() }), { 'Cache-Control': 'no-store' });
    /* o app descobre a porta http da banda a partir do endereço https digitado */
    if (rota === '/info') return corpo(200, 'application/json', JSON.stringify({ app: 'cifras-retiro', http: PORTA_HTTP, https: PORTA_HTTPS, instancia: INSTANCIA }), { ...CORS, 'Cache-Control': 'no-store' });
    if (rota === '/ping') return corpo(200, 'application/json; charset=utf-8', JSON.stringify({ ok: true, agora: Date.now(), ips: reais }), { ...CORS, 'Cache-Control': 'no-store' });
    if (rota === '/ca.crt') { // DER: é o formato que o iOS reconhece como perfil de certificado
      return corpo(200, 'application/x-x509-ca-cert', caDer, { 'Content-Disposition': 'attachment; filename="cifras-ensaio-local.crt"', 'Cache-Control': 'no-store' });
    }
    if (rota === '/ca.pem') {
      return corpo(200, 'application/x-pem-file', ca.certPem, { 'Content-Disposition': 'attachment; filename="cifras-ensaio-local.pem"', 'Cache-Control': 'no-store' });
    }
    const est = Object.prototype.hasOwnProperty.call(ESTATICOS, rota) ? ESTATICOS[rota] : null;
    if (est) {
      let dados;
      try { dados = fs.readFileSync(path.join(RAIZ, est[0])); } // lido a cada pedido: atualizou o repo, vale na hora
      catch { return corpo(404, 'text/plain; charset=utf-8', 'Não encontrado\n'); }
      return corpo(200, est[1], dados, { 'Cache-Control': 'no-cache' });
    }
    return corpo(404, 'text/plain; charset=utf-8', 'Não encontrado\n');
  }
  const aoPedido = (req, res) => {
    req.socket.usado = true;
    if (req.socket.encrypted) seguroOk.set(ipDe(req.socket), Date.now());
    Promise.resolve(atender(req, res)).catch(erro => {
      log(`ERRO ao atender ${req.method} ${String(req.url).slice(0, 60)}: ${erro && erro.stack || erro}`);
      if (!res.headersSent) json(res, { error: String(erro && erro.message || erro) }, 500); else res.destroy();
    });
  };
  const aoUpgrade = (req, soquete, head) => {
    soquete.usado = true;
    if (soquete.encrypted) seguroOk.set(ipDe(soquete), Date.now());
    soquete.on('error', () => soquete.destroy());
    const { rota, query } = partir(req);
    if (String(req.headers.upgrade).toLowerCase() === 'websocket' && ensaios.upgrade(req, soquete, head, rota, query)) return;
    WS.recusar(soquete, '404 Not Found', 'Não encontrado');
  };

  const seguro = https.createServer({ cert: folha.certPem, key: folha.keyPem, minVersion: 'TLSv1.2' }, aoPedido);
  const simples = http.createServer(aoPedido);
  /* Aparelho sem o certificado instalado (ou sem a confiança ligada) derruba o TLS: é a falha mais
   * comum. No TLS 1.2 isso pode chegar como tlsClientError; no 1.3 o aparelho recusa DEPOIS do
   * aperto de mão e só fecha a conexão. Então também conta "conexão segura fechada logo, sem nenhum
   * pedido, vinda de um aparelho que não fez pedido seguro com sucesso há pouco" (quem tem o
   * certificado faz pedidos; conexão de reserva aberta à toa por ele não gera aviso). */
  const avisosTls = new Map(); // ip → hora do último aviso (aparelho insiste várias vezes por segundo)
  const seguroOk = new Map();  // ip → hora do último pedido https atendido
  const avisarTls = (ip, motivo) => {
    const agora = Date.now();
    if (agora - (avisosTls.get(ip) || 0) < 30000) return;
    avisosTls.set(ip, agora);
    log(`${ip.padEnd(15)}  TLS RECUSADO pelo aparelho (${motivo}): certificado não instalado ou sem a confiança ligada?`);
  };
  seguro.on('tlsClientError', (erro, soquete) => avisarTls(ipDe(soquete._parent || soquete), erro.code || erro.message));
  seguro.on('secureConnection', ts => {
    const ip = ipDe(ts), desde = Date.now();
    ts.on('close', () => {
      if (ts.usado || Date.now() - desde > 3000 || Date.now() - (seguroOk.get(ip) || 0) < 120000) return;
      avisarTls(ip, 'fechou a conexão sem fazer pedido');
    });
  });
  for (const s of [seguro, simples]) {
    s.on('upgrade', aoUpgrade);
    s.on('clientError', (erro, soquete) => { if (!soquete.destroyed) soquete.destroy(); });
  }
  const aoFalhar = p => erro => {
    if (erro.code === 'EADDRINUSE') {
      console.error(`\nA porta ${p} já está em uso neste PC. Provavelmente o servidor já está aberto em outra janela`
        + ` (feche-a) ou outro programa usa a porta. Para descobrir quem: netstat -ano | findstr :${p}`);
    } else if (erro.code === 'EACCES') console.error(`\nO Windows não deixou abrir a porta ${p} (${erro.message}).`);
    else console.error(`\nErro ao abrir a porta ${p}:`, erro.message);
    process.exit(1);
  };
  simples.on('error', aoFalhar(PORTA_HTTP));
  seguro.on('error', aoFalhar(PORTA_HTTPS));

  const anunciar = () => {
    const barra = '='.repeat(72);
    console.log(`\n${barra}\n  ENDEREÇO DO PC PARA O APP (Compartilhar ensaio › Pelo PC da rede):\n`);
    for (const ip of reais) console.log(`      ${ip}${PORTA_HTTPS === 8443 ? '' : `:${PORTA_HTTPS}`}`);
    /* QR com o endereço (console de fundo preto: claro = bloco). A câmera lê direto da janela. */
    for (const ip of reais) {
      console.log(`\n  Aponte o app (Compartilhar ensaio › Pelo PC da rede › Ler QR do PC)${reais.length > 1 ? ` — ${ip}` : ''}:\n`);
      for (const l of qrTexto(linkDoPc(ip, PORTA_HTTPS))) console.log(`      ${l}`);
    }
    console.log(`\n  Página do PC (certificado e QR code para a banda):`);
    for (const ip of reais) console.log(`      http://${ip}:${PORTA_HTTP}/`);
    console.log(`${barra}`);
  };

  simples.listen(PORTA_HTTP, '0.0.0.0', () => seguro.listen(PORTA_HTTPS, '0.0.0.0', () => {
    console.log('\nCifras — ensaio pelo PC da rede (sem internet)\n');
    console.log(nova ? `Autoridade de certificados CRIADA agora em ${DADOS}` : `Autoridade de certificados: ${DADOS}`);
    if (nova) console.log('  (autoridade nova: o aparelho de quem conduz precisa instalar o certificado de novo)');
    anunciar();
    console.log(`\n  IMPRESSÃO DIGITAL (SHA-256) do certificado — confira no iPad, nos detalhes`);
    console.log(`  do perfil, ANTES de ligar a confiança. A referência é ESTA tela:`);
    console.log(`      ${impressao.slice(0, 47)}\n      ${impressao.slice(48)}`);
    if (todos.length > reais.length) console.log(`\n(placas virtuais, também cobertas pelo certificado: ${todos.filter(i => !reais.includes(i)).join(', ')})`);
    const lista = ensaios.listar();
    console.log(`\nEnsaios guardados neste PC: ${lista.length}${lista.length ? ' — ' + lista.map(e => `“${e.nome}” (${e.id})`).join(', ') : ''}`);
    console.log(`Pasta dos ensaios: ${PASTA_ENSAIOS}`);
    console.log('Se o Windows perguntar sobre o firewall, permita o Node.js (marque a rede privada e a pública).');
    console.log('Deixe esta janela aberta durante o ensaio. Para parar: Ctrl+C ou feche a janela.\n');
    if (process.platform === 'win32') abrirNavegador(!SEM_NAVEGADOR);
  }));

  /* abre a página do PC no navegador padrão. No Windows, localhost:<porta> pode ser de outro
   * programa (o wslrelay do WSL ocupa portas): só usa localhost se /info responder que é este
   * processo (mesma `instancia`); senão, o IP da rede. Com --sem-navegador só mostra o endereço. */
  function abrirNavegador(deVerdade) {
    const req = http.get({ host: 'localhost', port: PORTA_HTTP, path: '/info', timeout: 1500 }, res => {
      let txt = '';
      res.setEncoding('utf8');
      res.on('data', d => { if (txt.length < 2000) txt += d; });
      res.on('end', () => {
        let ok = false;
        try { const j = JSON.parse(txt); ok = j.app === 'cifras-retiro' && j.instancia === INSTANCIA; } catch {}
        abrir(ok ? `http://localhost:${PORTA_HTTP}/` : `http://${reais[0]}:${PORTA_HTTP}/`);
      });
    });
    req.on('timeout', () => req.destroy(new Error('tempo')));
    req.on('error', () => abrir(`http://${reais[0]}:${PORTA_HTTP}/`));
    let aberto = false;
    function abrir(url) {
      if (aberto) return;
      aberto = true;
      if (!deVerdade) { log(`página do PC (abra no navegador): ${url}`); return; }
      execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, erro => {
        if (erro) log(`não consegui abrir o navegador (${erro.message}); abra ${url}`);
        else log(`página do PC aberta no navegador: ${url}`);
      });
    }
  }

  /* a rede mudou (outro Wi-Fi, IP novo)? refaz o certificado do servidor sem precisar reiniciar */
  setInterval(() => {
    const agora = ipsDaMaquina();
    const mudou = agora.todos.length && agora.todos.join() !== todos.join();
    const velha = Date.now() - folhaDesde > 20 * 24 * 60 * 60 * 1000; // a folha vale 30 dias
    if (!mudou && !velha) return;
    if (mudou) ({ todos, reais } = agora);
    folha = criarFolha(ca, [...reais, ...todos]);
    folhaDesde = Date.now();
    seguro.setSecureContext({ cert: folha.certPem, key: folha.keyPem, minVersion: 'TLSv1.2' });
    if (!mudou) { log('certificado do servidor renovado'); return; }
    log(`A REDE MUDOU: IPs agora ${reais.join(', ')} — certificado do servidor refeito.`);
    log('Os links já criados usam o IP antigo: no app, pare de compartilhar e crie o link de novo.');
    anunciar();
  }, 10000).unref();
}

/* Servidor de ensaio não pode cair por causa de um pedido torto: registra e segue. */
process.on('uncaughtException', erro => console.error(`${hora()}  ERRO inesperado (o servidor continua): ${erro && erro.stack || erro}`));
process.on('unhandledRejection', erro => console.error(`${hora()}  ERRO inesperado (o servidor continua): ${erro && erro.stack || erro}`));

iniciar();
