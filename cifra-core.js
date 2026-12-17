/* Núcleo da cifra — compartilhado pelo app (index.html) e pela página do ensaio (ensaio.html).
 * Script clássico (sem módulo): as declarações abaixo viram globais do documento, então ele
 * precisa ser carregado ANTES do script principal de cada página.
 *
 * Conteúdo salvo: texto puro em que cada acorde vem entre \u0011 e \u0012. */
const CH_OPEN = '\u0011', CH_CLOSE = '\u0012'; // delimitadores internos de acorde
const TOKEN_RE = /\u0011([^\u0012]*)\u0012/g;

/* tolerante a null/número (dados de backup/sync podem vir tortos) e escapa aspas — também é usado em atributos */
const escHtml = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');

/* ---- quebra de linha inteligente ----
 * Linhas maiores que a tela são quebradas SEM perder o alinhamento: o par
 * acorde+letra é cortado na mesma coluna (em espaço da letra), então cada
 * acorde continua sobre a própria sílaba. Tablaturas não quebram (rolam). */
const TOKEN_G = /\u0011[^\u0012]*\u0012/g;
const stripTk = s => s.replace(/[\u0011\u0012]/g, '');
const visLen = s => stripTk(s).length;
/* tabs não são marcadas no conteúdo salvo (o parser achata o <span class="tablatura">),
 * então linhas de tablatura são detectadas por heurística: cordas com traços */
const isTabLine = v => v.includes('|-') || v.includes('-|');
const hasTabs = content => content.split('\n').some(l => isTabLine(stripTk(l)));
function stripTabs(content) {
  return content.split('\n').filter(l => !isTabLine(stripTk(l))).join('\n')
    .replace(/\n{3,}/g, '\n\n');
}
/* recorta a faixa de colunas visíveis [from, to) preservando tokens inteiros;
 * acorde que atravessa o corte vai para o segmento seguinte */
function sliceTokens(s, from, to) {
  let out = '', col = 0, i = 0, debt = 0; // debt: colunas que o acorde da borda ocupa além de `from`
  while (i < s.length) {
    if (s[i] === CH_OPEN) {
      const j = s.indexOf(CH_CLOSE, i);
      if (j === -1) { // token sem fechamento (conteúdo corrompido): emite o resto e sai
        if (col >= from) out += s.slice(i);
        break;
      }
      const chord = s.slice(i + 1, j);
      const w = chord.length;
      if (col >= from && col + w <= to) out += CH_OPEN + chord + CH_CLOSE;
      else if (col < from && col + w > from) { // atravessa `from`: entra inteiro no início do segmento
        out += CH_OPEN + chord + CH_CLOSE;
        debt = col + w - from; // o excedente é descontado dos espaços seguintes pra não deslocar o resto
      }
      col += w; i = j + 1;
    } else {
      if (col >= from && col < to) {
        if (debt > 0 && s[i] === ' ' && s[i + 1] === ' ') debt--; // come o espaço, mas deixa ao menos um
        else out += s[i];
      }
      col++; i++;
    }
  }
  return out;
}
function findCut(visible, cols) {
  const lim = Math.min(cols, visible.length - 1);
  for (let i = lim; i > 0; i--)
    if (visible[i] === ' ' && visible[i - 1] !== ' ') return i;
  return cols; // palavra maior que a tela: quebra dura
}
function wrapPair(chordLine, lyricLine, cols, out) {
  let c = chordLine, l = lyricLine, guard = 0;
  while ((visLen(l) > cols || visLen(c) > cols) && guard++ < 60) {
    const cut = findCut(l, cols);
    let rs = cut;
    while (l[rs] === ' ') rs++;
    // o 1º segmento vai até rs: acorde sobre os espaços consumidos pelo corte não pode sumir
    out.push(sliceTokens(c, 0, rs), l.slice(0, cut));
    c = sliceTokens(c, rs, Infinity);
    l = l.slice(rs);
  }
  out.push(c, l);
}
function wrapSingle(line, cols) {
  const segs = [];
  let s = line, guard = 0;
  while (visLen(s) > cols && guard++ < 60) {
    const v = stripTk(s);
    const cut = findCut(v, cols);
    let rs = cut;
    while (v[rs] === ' ') rs++;
    segs.push(sliceTokens(s, 0, cut));
    s = sliceTokens(s, rs, Infinity);
  }
  segs.push(s);
  return segs;
}
/* Quebra o conteúdo em linhas de tela e diz de qual linha ORIGINAL cada uma começa:
 * marks[k] = índice da linha original (antes da quebra) que a linha de tela k inicia,
 * ou undefined se k é continuação de uma linha quebrada. É a âncora do modo ao vivo:
 * fonte e largura de tela mudam a quebra, mas a linha original é a mesma em todo aparelho. */
function wrapLines(content, cols) {
  const src = String(content ?? '').split('\n');
  const out = [], marks = [];
  if (!isFinite(cols) || cols < 12) {
    src.forEach((l, i) => { out.push(l); marks.push(i); });
    return { lines: out, marks };
  }
  const isPure = ln => ln.indexOf(CH_OPEN) !== -1 && ln.replace(TOKEN_G, '').trim() === '';
  for (let i = 0; i < src.length; i++) {
    const start = out.length;
    const cur = src[i];
    const vis = stripTk(cur);
    if (isTabLine(vis)) { out.push(cur); marks[start] = i; continue; }
    if (isPure(cur) && i + 1 < src.length) {
      const next = src[i + 1];
      const nvis = stripTk(next);
      if (!isPure(next) && !isTabLine(nvis) && nvis.trim() !== '') {
        if (visLen(cur) > cols || visLen(next) > cols) wrapPair(cur, next, cols, out);
        else out.push(cur, next);
        marks[start] = i; marks[start + 1] = i + 1; // acorde e letra: os 2 primeiros segmentos
        i++;
        continue;
      }
    }
    if (visLen(cur) > cols) out.push(...wrapSingle(cur, cols));
    else out.push(cur);
    marks[start] = i;
  }
  marks.length = out.length;
  return { lines: out, marks };
}
function wrapContent(content, cols) {
  if (!isFinite(cols) || cols < 12) return content;
  return wrapLines(content, cols).lines.join('\n');
}
/* HTML da cifra para um <pre>: acordes em <b class="ch">, e no começo de cada linha original
 * um marcador vazio <i class="lm" data-l="N"></i> (invisível, não altera a coluna).
 * chordTag: abertura do elemento do acorde (o app usa um botão focável pros diagramas). */
function cifraHtml(content, cols, chordTag = '<b class="ch">') {
  const { lines, marks } = wrapLines(content, cols);
  return lines.map((ln, k) =>
    (marks[k] !== undefined ? `<i class="lm" data-l="${marks[k]}"></i>` : '')
    + escHtml(ln).replace(TOKEN_RE, chordTag + '$1</b>')
  ).join('\n');
}

/* ---- âncora de posição (modo ao vivo) ----
 * Posição = linha original no topo da área visível + fração do caminho até a próxima.
 * box: o elemento que rola; pre: o <pre> com os marcadores. */
function lineMarkers(pre) { return Array.from(pre.querySelectorAll('i.lm')); }
function readAnchor(box, pre) {
  const ms = lineMarkers(pre);
  if (!ms.length) return { line: 0, frac: 0 };
  const top = box.getBoundingClientRect().top;
  const y = k => ms[k].getBoundingClientRect().top - top; // relativo ao topo visível
  let k = 0;
  while (k + 1 < ms.length && y(k + 1) <= 1) k++;
  const y0 = y(k), y1 = k + 1 < ms.length ? y(k + 1) : y0;
  const frac = y1 > y0 ? Math.min(1, Math.max(0, -y0 / (y1 - y0))) : 0;
  return { line: +ms[k].dataset.l, frac: Math.round(frac * 1000) / 1000 };
}
/* scrollTop que põe a âncora {line, frac} no topo da área visível */
function anchorScrollTop(box, pre, a) {
  const ms = lineMarkers(pre);
  if (!ms.length) return 0;
  let k = ms.findIndex(m => +m.dataset.l >= (a?.line || 0));
  if (k < 0) k = ms.length - 1;
  const top = box.getBoundingClientRect().top - box.scrollTop;
  const y = m => m.getBoundingClientRect().top - top; // posição dentro do conteúdo rolável
  const y0 = y(ms[k]), y1 = k + 1 < ms.length ? y(ms[k + 1]) : y0;
  return Math.max(0, y0 + (y1 - y0) * (+ms[k].dataset.l === a?.line ? (a.frac || 0) : 0));
}
