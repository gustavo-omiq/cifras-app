'use strict';
/* QR code do PC para o app de quem conduz ("Ler QR do PC"): leva o endereço https deste PC
 * para o app já preenchido. Usa o mesmo gerador do app (vendor/qrcode.js, UMD → require).
 *
 * Contrato com o app: https://gustavo-omiq.github.io/cifras-app/#pc=<ip>:<porta https> */
const path = require('node:path');
const qrcode = require(path.join(__dirname, '..', '..', 'vendor', 'qrcode.js'));

const APP = 'https://gustavo-omiq.github.io/cifras-app/';
const linkDoPc = (ip, portaHttps) => `${APP}#pc=${ip}:${portaHttps}`;

/* correção 'M' e a menor versão que couber (typeNumber 0 = automático) */
function matriz(texto) {
  const q = qrcode(0, 'M');
  q.addData(texto);
  q.make();
  const n = q.getModuleCount();
  return Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c)));
}

/* QR em texto para o console de fundo PRETO: módulo escuro = espaço (o fundo), claro = bloco.
 * Duas linhas de módulos por linha de texto (▀ ▄ █), com margem clara de `margem` módulos. */
function qrTexto(texto, margem = 3) {
  const m = matriz(texto);
  const n = m.length, total = n + 2 * margem;
  const claro = (r, c) => {
    r -= margem; c -= margem;
    if (r < 0 || c < 0 || r >= n || c >= n) return true; // margem (quiet zone)
    return !m[r][c];
  };
  const linhas = [];
  for (let r = 0; r < total; r += 2) {
    let s = '';
    for (let c = 0; c < total; c++) {
      const cima = claro(r, c), baixo = r + 1 < total ? claro(r + 1, c) : false;
      s += cima && baixo ? '█' : cima ? '▀' : baixo ? '▄' : ' ';
    }
    linhas.push(s);
  }
  return linhas;
}

/* SVG para a página (fundo branco, módulos pretos, escalável) */
function qrSvg(texto, margem = 4) {
  const m = matriz(texto);
  const n = m.length, t = n + 2 * margem;
  let d = '';
  m.forEach((linha, r) => linha.forEach((escuro, c) => { if (escuro) d += `M${c + margem},${r + margem}h1v1h-1z`; }));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${t} ${t}" shape-rendering="crispEdges" role="img" aria-label="QR code do PC">`
    + `<rect width="${t}" height="${t}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

module.exports = { linkDoPc, matriz, qrTexto, qrSvg };
