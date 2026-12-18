'use strict';
/* WebSocket feito à mão (RFC 6455), sem dependências: só o necessário para o ensaio — texto
 * pequeno indo e vindo. Limites da revisão de segurança: quadros de controle ≤ 125 bytes e sem
 * fragmentar, mensagem ≤ 1 MB, no máximo MAX_FRAGMENTOS pedaços, cliente sempre mascara, total de
 * conexões limitado, e quem some sem avisar (aparelho que saiu do Wi-Fi) cai pelo ping periódico. */
const crypto = require('node:crypto');

const GUID_WS = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MENSAGEM = 1 << 20; // 1 MB: aqui só passam mensagens pequenas
const MAX_FRAGMENTOS = 1024;  // pedaços de uma mesma mensagem (quadros vazios não podem acumular sem fim)
const MAX_CONECTADOS = 128;   // uma banda tem meia dúzia de aparelhos; mais que isso é abuso
const ABERTO = 1, FECHANDO = 2, FECHADO = 3;
const conectados = new Set();

function quadro(opcode, dados = Buffer.alloc(0)) { // servidor → cliente: sem máscara
  const n = dados.length;
  let cab;
  if (n < 126) cab = Buffer.from([0x80 | opcode, n]);
  else if (n < 65536) { cab = Buffer.alloc(4); cab[0] = 0x80 | opcode; cab[1] = 126; cab.writeUInt16BE(n, 2); }
  else { cab = Buffer.alloc(10); cab[0] = 0x80 | opcode; cab[1] = 127; cab.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([cab, dados]);
}

/* resposta HTTP crua antes do aperto de mão (o soquete ainda não é WebSocket) */
function recusar(soquete, status, texto, cabecalhos = {}) {
  const corpo = Buffer.from(texto, 'utf8');
  const extra = Object.entries(cabecalhos).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  try {
    soquete.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain;charset=UTF-8\r\nContent-Length: ${corpo.length}\r\n`
      + `${extra}Connection: close\r\n\r\n` + corpo.toString('utf8'));
  } catch { soquete.destroy(); }
}

/* Faz o aperto de mão e devolve a conexão: { send(texto), close(codigo, motivo), readyState,
 * onmessage(texto), onclose() }. null = recusado (a resposta já foi mandada). `head` = bytes que
 * chegaram junto com o pedido de upgrade (já são quadros do WebSocket). */
function aceitar(req, soquete, head) {
  const chave = req.headers['sec-websocket-key'];
  if (!chave || !/^[A-Za-z0-9+/]{22}==$/.test(chave)) { recusar(soquete, '400 Bad Request', 'pedido WebSocket inválido'); return null; }
  if (conectados.size >= MAX_CONECTADOS) { recusar(soquete, '503 Service Unavailable', 'conexões demais'); return null; }
  const aceite = crypto.createHash('sha1').update(chave + GUID_WS).digest('base64');
  soquete.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${aceite}\r\n\r\n`);
  soquete.setNoDelay(true);

  const ws = { readyState: ABERTO, vivo: true, soquete, onmessage: null, onclose: null };
  conectados.add(ws);
  let buf = Buffer.alloc(0), partes = [], tamPartes = 0, tipoPartes = 0;

  ws.send = texto => {
    if (ws.readyState !== ABERTO || soquete.destroyed) return;
    soquete.write(quadro(0x1, Buffer.from(texto, 'utf8')));
  };
  ws.close = (codigo = 1000, motivo = '') => {
    if (ws.readyState !== ABERTO) return;
    ws.readyState = FECHANDO;
    const m = Buffer.from(String(motivo), 'utf8').subarray(0, 120);
    const corpo = Buffer.alloc(2 + m.length); corpo.writeUInt16BE(codigo, 0); m.copy(corpo, 2);
    if (!soquete.destroyed) soquete.end(quadro(0x8, corpo));
    buf = Buffer.alloc(0); partes = []; tamPartes = 0;
    setTimeout(() => soquete.destroy(), 2000).unref(); // não espera para sempre o outro lado fechar
    sair();
  };
  let saiu = false;
  function sair() {
    if (saiu) return;
    saiu = true;
    conectados.delete(ws);
    if (ws.onclose) try { ws.onclose(); } catch (e) { console.error('ws onclose:', e); }
  }

  function aoReceber(opcode, dados) {
    if (opcode === 0x8) { // close: devolve o mesmo código (se válido), como o Worker
      const c = dados.length >= 2 ? dados.readUInt16BE(0) : 1000;
      ws.close(c >= 1000 && c < 5000 && c !== 1005 && c !== 1006 ? c : 1000);
      return;
    }
    if (opcode === 0x9) { if (!soquete.destroyed) soquete.write(quadro(0xA, dados)); return; } // ping → pong
    if (opcode === 0xA) { ws.vivo = true; return; }                                            // pong
    if (opcode === 0x2) return;                       // binário: o Worker ignora, aqui também
    if (opcode !== 0x1) { ws.close(1002, 'opcode invalido'); return; }
    ws.vivo = true;
    if (ws.onmessage) ws.onmessage(dados.toString('utf8'));
  }

  const aoDados = pedaco => {
    if (ws.readyState !== ABERTO) return; // depois do close, o que chegar é descartado
    buf = buf.length ? Buffer.concat([buf, pedaco]) : pedaco;
    for (;;) {
      if (ws.readyState !== ABERTO || buf.length < 2) return;
      const fin = !!(buf[0] & 0x80), opcode = buf[0] & 0x0f, mascarado = !!(buf[1] & 0x80);
      let n = buf[1] & 0x7f, pos = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); pos = 4; }
      else if (n === 127) {
        if (buf.length < 10) return;
        const grande = buf.readBigUInt64BE(2);
        if (grande > BigInt(MAX_MENSAGEM)) { ws.close(1009, 'grande demais'); return; }
        n = Number(grande); pos = 10;
      }
      if ((buf[0] & 0x70) || !mascarado) { ws.close(1002, 'quadro invalido'); return; } // cliente sempre mascara
      if (opcode >= 0x8 && (n > 125 || !fin)) { ws.close(1002, 'controle invalido'); return; } // RFC 6455 §5.5
      if (n > MAX_MENSAGEM) { ws.close(1009, 'grande demais'); return; }
      if (buf.length < pos + 4 + n) return; // quadro ainda incompleto
      const mascara = buf.subarray(pos, pos + 4);
      const dados = Buffer.from(buf.subarray(pos + 4, pos + 4 + n));
      for (let i = 0; i < n; i++) dados[i] ^= mascara[i & 3];
      buf = buf.subarray(pos + 4 + n);
      if (opcode >= 0x8) { aoReceber(opcode, dados); continue; }          // controle: nunca fragmenta
      if (opcode === 0 && !partes.length) { ws.close(1002, 'continuacao sem inicio'); return; }
      if (opcode !== 0 && partes.length) { ws.close(1002, 'mensagem nova no meio de outra'); return; }
      if (opcode !== 0) tipoPartes = opcode;                               // início de mensagem
      partes.push(dados); tamPartes += n;
      if (tamPartes > MAX_MENSAGEM || partes.length > MAX_FRAGMENTOS) { ws.close(1009, 'grande demais'); return; }
      if (fin) {
        const tudo = partes.length === 1 ? partes[0] : Buffer.concat(partes);
        partes = []; tamPartes = 0;
        aoReceber(tipoPartes, tudo);
      }
    }
  };
  soquete.on('data', aoDados);
  soquete.on('error', () => soquete.destroy());
  /* o servidor http cria soquetes "meio abertos": sem isto, o aparelho que some (FIN) nunca sai */
  soquete.on('end', () => soquete.destroy());
  soquete.on('close', () => { ws.readyState = FECHADO; sair(); });
  if (head && head.length) setImmediate(() => aoDados(Buffer.from(head)));
  return ws;
}

/* ping periódico: derruba quem sumiu sem avisar */
setInterval(() => {
  for (const ws of conectados) {
    if (!ws.vivo) { ws.soquete.destroy(); continue; }
    ws.vivo = false;
    if (!ws.soquete.destroyed) ws.soquete.write(quadro(0x9));
  }
}, 25000).unref();

module.exports = { aceitar, recusar, ABERTO, total: () => conectados.size };
