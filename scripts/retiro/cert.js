'use strict';
/* Certificados do "modo retiro": o app (https, GitHub Pages) só consegue falar com o PC da rede
 * local se o PC servir HTTPS/WSS com um certificado em que o iPad confie. Aqui geramos uma
 * autoridade própria (CA) e os certificados do servidor, montando o X.509 v3 (DER/ASN.1) na mão
 * e assinando com ECDSA P-256 + SHA-256. Só `node:crypto`: o Windows não tem openssl.
 *
 * A CA nasce travada: nameConstraints só deixa valer IPs de rede privada e nomes `.local`
 * (e-mail e URI ficam presos a um nome impossível, IPv6 é excluído por inteiro) e o uso é só
 * autenticar servidor. Mesmo que a chave vaze, ela não serve para se passar por um site da
 * internet, assinar e-mail ou código. */
const crypto = require('node:crypto');
const os = require('node:os');

/* ---------- DER ---------- */
function tlv(tag, ...partes) {
  const corpo = Buffer.concat(partes.map(p => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  const n = corpo.length;
  let cab;
  if (n < 0x80) cab = Buffer.from([tag, n]);
  else if (n < 0x100) cab = Buffer.from([tag, 0x81, n]);
  else if (n < 0x10000) cab = Buffer.from([tag, 0x82, n >> 8, n & 0xff]);
  else throw new Error('DER grande demais');
  return Buffer.concat([cab, corpo]);
}
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
const octet = b => tlv(0x04, b);
const bitString = b => tlv(0x03, Buffer.from([0]), b); // 0 bits sem uso
const bool = v => tlv(0x01, [v ? 0xff : 0x00]);
const utf8 = s => tlv(0x0c, Buffer.from(s, 'utf8'));
const ctx = (n, ...p) => tlv(0xa0 | n, ...p); // [n] construído (EXPLICIT / SEQUENCE implícita)
const ctxPrim = (n, b) => tlv(0x80 | n, b); // [n] primitivo (IMPLICIT)
function inteiro(valor) { // número pequeno ou Buffer sem sinal
  let b = Buffer.isBuffer(valor) ? valor : Buffer.from([valor]);
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); // mantém positivo
  return tlv(0x02, b);
}
function oid(texto) {
  const n = texto.split('.').map(Number);
  const bytes = [n[0] * 40 + n[1]];
  for (const v of n.slice(2)) {
    const grupo = [v & 0x7f];
    for (let r = v >>> 7; r > 0; r >>>= 7) grupo.unshift((r & 0x7f) | 0x80);
    bytes.push(...grupo);
  }
  return tlv(0x06, bytes);
}
function utcTime(d) { // datas até 2049 usam UTCTime (AAMMDDhhmmssZ)
  const p = n => String(n).padStart(2, '0');
  if (d.getUTCFullYear() >= 2050) throw new Error('validade além de 2049');
  return tlv(0x17, Buffer.from(p(d.getUTCFullYear() % 100) + p(d.getUTCMonth() + 1) + p(d.getUTCDate())
    + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + 'Z', 'ascii'));
}
/* lê um elemento DER em `buf` a partir de `pos` */
function ler(buf, pos = 0) {
  let n = buf[pos + 1], ini = pos + 2;
  if (n & 0x80) { const q = n & 0x7f; n = 0; for (let i = 0; i < q; i++) n = (n << 8) | buf[ini + i]; ini += q; }
  return { tag: buf[pos], ini, fim: ini + n, bruto: buf.subarray(pos, ini + n) };
}

/* ---------- peças do certificado ---------- */
const OID = {
  ecdsaSha256: '1.2.840.10045.4.3.2', cn: '2.5.4.3', org: '2.5.4.10',
  ski: '2.5.29.14', keyUsage: '2.5.29.15', san: '2.5.29.17', basic: '2.5.29.19',
  nameConstraints: '2.5.29.30', aki: '2.5.29.35', eku: '2.5.29.37', serverAuth: '1.3.6.1.5.5.7.3.1',
};
const ALG = seq(oid(OID.ecdsaSha256)); // ecdsa-with-SHA256 (sem parâmetros)
const DIA = 24 * 60 * 60 * 1000;
const VALIDADE_FOLHA_DIAS = 30; // curta de propósito: o servidor refaz a folha a cada início (o iOS aceita até 398)
const VALIDADE_CA_DIAS = 730; // 2 anos: depois disso, gerar outra e reinstalar nos aparelhos

/* Redes que a CA pode atender: endereço + máscara (8 bytes cada, RFC 5280) */
const REDES_PRIVADAS = [
  [10, 0, 0, 0, 255, 0, 0, 0],        // 10.0.0.0/8
  [172, 16, 0, 0, 255, 240, 0, 0],    // 172.16.0.0/12
  [192, 168, 0, 0, 255, 255, 0, 0],   // 192.168.0.0/16
  [169, 254, 0, 0, 255, 255, 0, 0],   // 169.254.0.0/16 (link-local)
];
const DNS_PERMITIDO = 'local'; // "local" e qualquer coisa terminada em ".local" (mDNS); nada público
/* Tipo de nome sem restrição fica LIVRE. Para e-mail e URI não ficarem livres, permitimos só o
 * domínio reservado "invalid" (RFC 2606), que nunca existe: na prática, nenhum. */
const NOME_IMPOSSIVEL = 'invalid';

const nome = (cn, org) => seq(...(org ? [set(seq(oid(OID.org), utf8(org)))] : []), set(seq(oid(OID.cn), utf8(cn))));
const ext = (id, critica, valor) => seq(oid(id), ...(critica ? [bool(true)] : []), octet(valor));
const serialAleatorio = () => { const b = crypto.randomBytes(16); b[0] = (b[0] & 0x7f) | 0x40; return b; }; // positivo, 128 bits
const novaChave = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
/* identificador da chave: SHA-1 do ponto público (os 65 bytes finais do SubjectPublicKeyInfo P-256) */
const idDaChave = spki => crypto.createHash('sha1').update(spki.subarray(spki.length - 65)).digest();
const pem = (rotulo, der) => `-----BEGIN ${rotulo}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${rotulo}-----\n`;

function ipv4Bytes(ip) {
  const p = String(ip).split('.');
  if (p.length !== 4 || p.some(x => !/^\d{1,3}$/.test(x) || +x > 255)) throw new Error(`IP inválido: ${ip}`);
  return p.map(Number);
}
function ehIpPrivado(ip) {
  let b; try { b = ipv4Bytes(ip); } catch { return false; }
  return REDES_PRIVADAS.some(r => b.every((v, i) => (v & r[i + 4]) === r[i]));
}

function montar({ sujeito, emissor, spki, chaveQueAssina, dias, extensoes }) {
  const de = new Date(Date.now() - DIA); // um dia atrás: tolera relógio errado nos aparelhos
  de.setUTCMilliseconds(0);
  const ate = new Date(de.getTime() + dias * DIA);
  const tbs = seq(
    ctx(0, inteiro(2)), // versão 3
    inteiro(serialAleatorio()),
    ALG, emissor, seq(utcTime(de), utcTime(ate)), sujeito, spki,
    ctx(3, seq(...extensoes)),
  );
  const assinatura = crypto.sign('sha256', tbs, chaveQueAssina); // ECDSA já sai em DER
  return pem('CERTIFICATE', seq(tbs, ALG, bitString(assinatura)));
}

/** Autoridade raiz local. Instalada e confiada UMA vez em cada iPad/iPhone. */
function criarCA(nomeDoPc = os.hostname()) {
  const { publicKey, privateKey } = novaChave();
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const sujeito = nome(`Cifras — ensaio local (${nomeDoPc})`, 'Cifras');
  const permitidos = [
    ...REDES_PRIVADAS.map(r => seq(ctxPrim(7, Buffer.from(r)))),   // iPAddress
    seq(ctxPrim(2, Buffer.from(DNS_PERMITIDO, 'ascii'))),          // dNSName
    seq(ctxPrim(1, Buffer.from(NOME_IMPOSSIVEL, 'ascii'))),        // rfc822Name (e-mail): nenhum
    seq(ctxPrim(6, Buffer.from(NOME_IMPOSSIVEL, 'ascii'))),        // URI: nenhuma
  ];
  /* defesa extra: os permitidos só listam IPv4; aqui o IPv6 inteiro (::/0) fica excluído às claras */
  const excluidos = [seq(ctxPrim(7, Buffer.alloc(32)))];
  const certPem = montar({
    sujeito, emissor: sujeito, spki, chaveQueAssina: privateKey, dias: VALIDADE_CA_DIAS,
    extensoes: [
      ext(OID.basic, true, seq(bool(true), inteiro(0))),            // CA:TRUE, pathlen 0
      ext(OID.keyUsage, true, tlv(0x03, [0x01, 0x06])),             // keyCertSign + cRLSign
      ext(OID.ski, false, octet(idDaChave(spki))),
      ext(OID.eku, false, seq(oid(OID.serverAuth))),                // só autentica servidor (vale para a cadeia)
      ext(OID.nameConstraints, true, seq(ctx(0, ...permitidos), ctx(1, ...excluidos))), // permitted + excluded
    ],
  });
  return { certPem, keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

/* Emite uma folha com os nomes dados ({ ip } ou { dns }), SEM conferir se a CA os cobre. */
function emitirFolha(ca, rotulo, nomes) {
  const x509 = new crypto.X509Certificate(ca.certPem);
  /* nome do emissor = campo "subject" da CA, copiado byte a byte do certificado dela */
  const tbsCa = ler(x509.raw, ler(x509.raw).ini);
  let p = tbsCa.ini;
  for (let i = 0; i < 5; i++) p = ler(x509.raw, p).fim; // versão, serial, algoritmo, emissor, validade
  const emissor = Buffer.from(ler(x509.raw, p).bruto);
  const spkiCa = x509.publicKey.export({ type: 'spki', format: 'der' });

  const { publicKey, privateKey } = novaChave();
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const certPem = montar({
    /* O CN leva o IP só como rótulo (quem vale é o subjectAltName). Não pode ser o IP puro:
     * sem dNSName no SAN, um CN com cara de nome de site ("192.168.0.5") é conferido contra a
     * restrição de DNS da CA e o certificado é recusado (visto no openssl: erro 47). */
    sujeito: nome(`Cifras ensaio local (${rotulo})`), emissor, spki, dias: VALIDADE_FOLHA_DIAS,
    chaveQueAssina: crypto.createPrivateKey(ca.keyPem),
    extensoes: [
      ext(OID.basic, true, seq()),                                   // CA:FALSE
      ext(OID.keyUsage, true, tlv(0x03, [0x07, 0x80])),              // digitalSignature
      ext(OID.eku, false, seq(oid(OID.serverAuth))),
      ext(OID.san, false, seq(...nomes.map(n => (n.dns
        ? ctxPrim(2, Buffer.from(n.dns, 'ascii'))                    // dNSName
        : ctxPrim(7, Buffer.from(ipv4Bytes(n.ip))))))),              // iPAddress
      ext(OID.ski, false, octet(idDaChave(spki))),
      ext(OID.aki, false, seq(ctxPrim(0, idDaChave(spkiCa)))),
    ],
  });
  return { certPem, keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

/** Certificado do servidor para os IPs dados (todos precisam ser de rede privada). */
function criarFolha(ca, ips) {
  ips = [...new Set(ips)];
  if (!ips.length) throw new Error('criarFolha: nenhum IP');
  const fora = ips.filter(ip => !ehIpPrivado(ip));
  if (fora.length) throw new Error(`IP fora das redes privadas (a CA não cobre): ${fora.join(', ')}`);
  return emitirFolha(ca, ips[0], ips.map(ip => ({ ip })));
}

/** SÓ PARA O TESTE: folha de propósito PROIBIDA (leva também o nome público `example.com`), para
 * provar que o aparelho aplica o nameConstraints da CA. Quem respeita a restrição TEM de recusar
 * a conexão; quem aceitar mostra que a trava da CA não vale naquele aparelho. */
const NOME_DE_PROVA = 'example.com';
function criarFolhaDeProva(ca, ips) {
  ips = [...new Set(ips)].filter(ehIpPrivado);
  return emitirFolha(ca, `prova ${ips[0]}`, [...ips.map(ip => ({ ip })), { dns: NOME_DE_PROVA }]);
}

module.exports = { criarCA, criarFolha, criarFolhaDeProva, ehIpPrivado, NOME_DE_PROVA, VALIDADE_FOLHA_DIAS, VALIDADE_CA_DIAS };
