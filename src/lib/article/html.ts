/**
 * Статья в WP-HTML ↔ файлы прогона. Код — блоки EnlighterJS (Style Guide п. 9), имя файла — первая
 * строка-комментарий кода («# producer.py · …»), место вывода — блок generic со строкой
 * «[[output ИМЯ]]» (style/sat-delta.md). Линтер требует ровно class + data-enlighter-language,
 * поэтому имя файла не может быть атрибутом.
 */
const PRE = /<pre class="EnlighterJSRAW" data-enlighter-language="([a-z]+)">([\s\S]*?)<\/pre>/g;
const OUTPUT = /^\s*\[\[output ([\w./-]+)\]\]\s*$/;
// После вставки вывода место остаётся помеченным комментарием: повторный прогон (правка кода)
// вставляет вывод туда же. Комментарий не виден на странице и выпадает из проверок линтера.
const FILLED =
  /<!-- output ([\w./-]+) -->\n<pre class="EnlighterJSRAW" data-enlighter-language="generic">[\s\S]*?<\/pre>/g;
const FILE_COMMENT = /^\s*(?:#|--|\/\/|<!--)\s*([\w./-]+\.[\w]+|Dockerfile|Makefile)(?=\s|·|$)/;
export const MAX_OUTPUT_LINES = 80;
/**
 * Кнопка решения задания (sat-delta п. 5). Тема сайтов ставит summary{display:block} и прячет маркер
 * раскрытия, поэтому значок и подсказка — в самом тексте (ToDo 102, вид выбран автором 17.11).
 * Тот же образец проверяет линтер (профиль sat, solution_summary).
 */
export const SOLUTION_SUMMARY = "<strong>▶ Решение</strong> (нажмите, чтобы открыть)";

/** Любой `<summary>` со словом «Решение» приводится к образцу. Другие `<summary>` не трогаем. */
export function solutionButtons(html: string): string {
  return html.replace(/<summary\b[^>]*>([\s\S]*?)<\/summary>/g, (m, inner: string) =>
    /решение/i.test(inner.replace(/<[^>]+>/g, "")) ? `<summary>${SOLUTION_SUMMARY}</summary>` : m,
  );
}

/**
 * Таблицы (sat-delta п. 3, ToDo 104). Тема спутников ставит ячейкам таблицы без класса
 * text-align:center, а ширину колонок браузер берёт по самому длинному слову: длинное имя
 * параметра раздувает свою колонку, текстовые колонки сжимаются до слога в строке. Поэтому:
 * ширина колонок в шапке — по доле текста, выравнивание влево, в длинных именах точки переноса
 * `<wbr>` после «.», «_», «/» и между частями CamelCase. Стиль инлайном: автор WP без unfiltered_html, kses оставляет
 * width и text-align. Тег `<table>` остаётся без атрибутов: по нему таблицу ищет линтер.
 * Повторный вызов даёт тот же результат: старые стили и `<wbr>` снимаются и считаются заново.
 */
export const LONG_WORD = 16;
const MIN_SHARE = 0.08;

function cellText(inner: string): string {
  return unescapeHtml(inner.replace(/<[^>]+>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

/** Куски длинного имени между точками переноса: после «.», «_», «/», затем по CamelCase. */
function pieces(word: string): string[] {
  if (word.length < LONG_WORD) return [word];
  return word
    .split(/(?<=[._/])(?=[^\s._/])/)
    .flatMap((p) => (p.length < LONG_WORD ? [p] : p.split(/(?<=[a-z])(?=[A-Z])/)));
}

function breakLong(inner: string): string {
  return inner
    .split(/(<[^>]+>)/)
    .map((seg) => (seg.startsWith("<") ? seg : seg.replace(/\S+/g, (w) => pieces(w).join("<wbr>"))))
    .join("");
}

function longestChunk(text: string): number {
  return Math.max(
    0,
    ...text
      .split(/\s+/)
      .flatMap(pieces)
      .map((w) => w.length),
  );
}

/**
 * Доли ширины колонок в процентах. Цель — одинаковое число строк в ячейках ряда: доля по средней
 * длине текста. Но колонка не уже самого длинного неразрывного куска (из TABLE_CHARS знаков на ряд
 * таблицы, около 750 px темы): такие колонки фиксируются, остаток делится по тексту.
 */
export const TABLE_CHARS = 90;
export function columnShares(rows: string[][]): number[] {
  const n = Math.max(0, ...rows.map((r) => r.length));
  if (!n) return [];
  const cols = Array.from({ length: n }, (_, i) => rows.map((r) => r[i] ?? ""));
  const mean = cols.map((c) => Math.max(1, c.reduce((a, t) => a + t.length, 0) / c.length));
  const floor = cols.map((c) =>
    Math.max(MIN_SHARE, Math.max(0, ...c.map(longestChunk)) / TABLE_CHARS),
  );
  const floorSum = floor.reduce((a, b) => a + b, 0);
  if (floorSum > 0.9) for (let i = 0; i < n; i++) floor[i] *= 0.9 / floorSum;
  const share = new Array<number>(n).fill(0);
  const fixed = new Set<number>();
  for (;;) {
    const free = [...Array(n).keys()].filter((i) => !fixed.has(i));
    const left = 1 - [...fixed].reduce((a, i) => a + share[i], 0);
    const sum = free.reduce((a, i) => a + mean[i], 0);
    for (const i of free) share[i] = (left * mean[i]) / sum;
    const low = free.filter((i) => share[i] < floor[i]);
    if (!low.length || low.length === free.length) break;
    for (const i of low) {
      share[i] = floor[i];
      fixed.add(i);
    }
  }
  const total = share.reduce((a, b) => a + b, 0);
  const pct = share.map((r) => Math.round((r / total) * 100));
  pct[pct.indexOf(Math.max(...pct))] += 100 - pct.reduce((a, b) => a + b, 0);
  return pct;
}

/**
 * Идентификаторы в `<code>` (ToDo 104, решение автора 18.11). Плагин Encyclopedia Pro на сайтах
 * подсвечивает термины и внутри имён: Join в SortMergeJoin, Shuffle в ShuffledHashJoin, Partition
 * в spark.sql.adaptive.coalescePartitions. Внутри `<code>` он ссылок не ставит (0 на 475 постах трёх
 * сайтов 18.11). Линтер профиля sat (`code_idents`) пускает `<code>` только вокруг одного имени.
 * Имя: snake_case и `__dunder`, lowerCamel (`groupBy`, не `macOS`), CamelCase из трёх слов и длиннее
 * (`SortMergeJoin`, не `ClickHouse`), точечное имя со строчной буквы или из трёх частей
 * (`spark.sql.shuffle.partitions`, `producer.py`, не `Node.js` и не домен), вызов `count()`.
 * Код, ссылки, заголовки, `<summary>` и `<strong>` не трогаем. Повторный вызов даёт тот же результат.
 */
const SKIP_IN = new Set([
  "pre",
  "code",
  "a",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "summary",
  "strong",
  "b",
  "script",
  "style",
]);
const DOMAIN_END = /\.(?:ru|com|org|io|net|dev|ai|app|html?)$/;

export function isIdent(w: string): boolean {
  if (!/[A-Za-z]/.test(w)) return false;
  if (/^[A-Za-z_]\w*\(\)$/.test(w)) return true;
  if (/_/.test(w) && /^[A-Za-z_][\w.]*$/.test(w)) return true;
  if (/^[a-z]+[A-Z][a-z]/.test(w) && /^[A-Za-z]\w*$/.test(w)) return true;
  if (/^[A-Z]\w*$/.test(w) && (w.match(/[a-z][A-Z]/g)?.length ?? 0) >= 2) return true;
  if (/^[A-Za-z]\w*(?:\.[A-Za-z]\w*)+(?:\(\))?$/.test(w) && !DOMAIN_END.test(w)) {
    const parts = w.replace(/\(\)$/, "").split(".");
    return /^[a-z]/.test(w) || parts.length >= 3 || parts.some((x) => /^[a-z]+[A-Z]/.test(x));
  }
  return false;
}

export function codeIdents(html: string): string {
  const stack: string[] = [];
  return html
    .split(/(<!--[\s\S]*?-->|<[^>]+>)/)
    .map((seg) => {
      if (seg.startsWith("<")) {
        const m = /^<(\/?)([a-zA-Z][\w-]*)/.exec(seg);
        if (m && SKIP_IN.has(m[2].toLowerCase())) {
          if (m[1]) {
            const i = stack.lastIndexOf(m[2].toLowerCase());
            if (i >= 0) stack.splice(i);
          } else if (!seg.endsWith("/>")) stack.push(m[2].toLowerCase());
        }
        return seg;
      }
      if (stack.length) return seg;
      return seg.replace(/(?<![\w./&#@-])[A-Za-z_][\w.]*(?:\(\))?(?<!\.)(?![\w(-])/g, (w) =>
        isIdent(w) ? `<code>${w}</code>` : w,
      );
    })
    .join("");
}

/** Строка meta «Главные термины» (content-rules R3) в том же разборе, что у линтера (R2). */
export function leadTermsOf(meta: string): string[] {
  const m = /^-\s*\*\*Главные термины:\*\*\s*(.+)$/m.exec(meta);
  if (!m) return [];
  return m[1]
    .split(",")
    .map((t) => t.trim().replace(/^`+|`+$/g, ""))
    .filter(Boolean);
}

const LEAD = /<p>(?!&nbsp;<\/p>)([\s\S]*?)<\/p>/;
const LEAD_SKIP = new Set(["code", "a", "strong", "b"]);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Главные термины в лиде жирным (content-rules R2) ставит код, а не модель: kafka 553 ушла в WP без
 * жирного, потому что статью написали до правила, а потолок правок был выбран (решение автора 21.11).
 * Лид — первый `<p>`, как у линтера. Прежний `<strong>`/`<b>` в лиде снимается, затем первое вхождение
 * каждого термина (без учёта регистра, целым словом, вне `<code>` и `<a>`) оборачивается в `<strong>`.
 * Длинные термины раньше коротких: «Kafka log compaction» не съедается «Kafka». Термина нет в лиде —
 * он не выделяется, провал R2 остаётся для revise. Повторный вызов даёт тот же результат.
 */
export function leadTerms(html: string, terms: string[]): string {
  if (!terms.length) return html;
  const m = LEAD.exec(html);
  if (!m) return html;
  let lead = m[1].replace(/<\/?(?:strong|b)>/g, "");
  for (const term of [...terms].sort((a, b) => b.length - a.length)) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(term)}(?![\\p{L}\\p{N}_])`, "iu");
    const stack: string[] = [];
    let done = false;
    lead = lead
      .split(/(<[^>]+>)/)
      .map((seg) => {
        if (seg.startsWith("<")) {
          const t = /^<(\/?)([a-zA-Z][\w-]*)/.exec(seg);
          if (t && LEAD_SKIP.has(t[2].toLowerCase())) {
            if (t[1]) stack.pop();
            else stack.push(t[2].toLowerCase());
          }
          return seg;
        }
        if (done || stack.length) return seg;
        return seg.replace(re, (w) => {
          done = true;
          return `<strong>${w}</strong>`;
        });
      })
      .join("");
  }
  return `${html.slice(0, m.index)}<p>${lead}</p>${html.slice(m.index + m[0].length)}`;
}

/**
 * Всё, что черновик получает перед проверками и публикацией: термины лида жирным (список из meta),
 * кнопки решений, имена в code, таблицы.
 */
export function normalizeArticle(html: string, terms: string[] = []): string {
  // Точки переноса снимаем первыми: имя, разрезанное `<wbr>`, codeIdents принимал за несколько имён, и
  // повторный вызов портил ячейку (`config/max_poll_records` → `max_`, `poll_` в отдельных `<code>`).
  const whole = html
    .split(/(<pre[\s\S]*?<\/pre>)/)
    .map((part, i) => (i % 2 ? part : part.replace(/<wbr>/g, "")))
    .join("");
  return headingGaps(
    unwrapBlocks(
      refsSection(bodyColons(tableLayout(codeIdents(solutionButtons(leadTerms(whole, terms)))))),
    ),
  );
}

/**
 * Строка `&nbsp;` перед каждым `<h2>`/`<h3>` (линтер: «Отступ &nbsp; перед заголовками»). Механика, а не
 * повод переписывать статью моделью (решение автора 11.12: spark 462, 830 ушли в gate_failed только из-за неё).
 * Вызывается после unwrapBlocks: один блок — одна строка. Внутри `<pre>` не трогаем.
 */
export function headingGaps(html: string): string {
  return html
    .split(/(<pre[\s\S]*?<\/pre>)/)
    .map((part, i) => {
      if (i % 2) return part;
      const out: string[] = [];
      for (const line of part.split("\n")) {
        if (/^\s*<h[23]>/.test(line)) {
          let j = out.length - 1;
          while (j >= 0 && !out[j].trim()) j--;
          if (j < 0 || out[j].trim() !== "&nbsp;") {
            // Пустые строки между блоками линтер считает строками: `&nbsp;` ставим вплотную к заголовку.
            out.push("&nbsp;");
          } else if (j !== out.length - 1) {
            out.splice(j + 1);
          }
        }
        out.push(line);
      }
      return out.join("\n");
    })
    .join("");
}

// Порт lint/wiki_unwrap.py (копия bds-content): один блок — одна строка файла, <pre> не трогаем.
const BLOCK_TAGS =
  "p|h[1-6]|ul|ol|li|table|thead|tbody|tfoot|tr|td|th|blockquote|pre|div|figure|figcaption|section|article";
const BLOCK_OPEN = new RegExp(
  `^\\s*(?:&nbsp;|<!--|\\[(?:github_banner|cbanner)\\b|<(?:img|hr|br)\\b|</?(?:${BLOCK_TAGS})\\b)`,
  "i",
);
const BLOCK_CLOSE = new RegExp(
  `(?:&nbsp;|-->|/>|<(?:hr|br)\\s*/?>|</(?:${BLOCK_TAGS})>)\\s*$`,
  "i",
);

/** Мягкие переносы внутри блока: WordPress (wpautop) делает из них <br />, линтер их валит. */
export function unwrapBlocks(html: string): string {
  return html
    .split(/(<pre[\s\S]*?<\/pre>)/)
    .map((part, i) => {
      if (i % 2) return part;
      const buf: string[] = [];
      for (const line of part.split("\n")) {
        const prev = buf[buf.length - 1];
        if (
          prev === undefined ||
          !line.trim() ||
          !prev.trim() ||
          BLOCK_OPEN.test(line) ||
          BLOCK_CLOSE.test(prev)
        )
          buf.push(line);
        else buf[buf.length - 1] = `${prev.trimEnd()} ${line.trimStart()}`;
      }
      return buf.join("\n");
    })
    .join("");
}

const REFS_HEAD = /<h[23]>Референсные ссылки<\/h[23]>/;

/**
 * Раздел референсов в форме линтера: H2, сразу за ним список <ul>. Модель любит вводный абзац
 * над списком и вывод под ним, линтер тогда раздела не видит (12 снятых тем 03.12). Абзацы
 * раздела убираем, <ol> делаем <ul>, пустые строки в списке снимаем. Шорткоды после списка
 * остаются.
 */
export function refsSection(html: string): string {
  const m = REFS_HEAD.exec(html);
  if (!m) return html;
  const start = m.index + m[0].length;
  const rest = html.slice(start);
  const next = rest.search(/(?:&nbsp;\s*\n\s*)?<h[23]>/);
  const zone = next < 0 ? rest : rest.slice(0, next);
  // Абзац со ссылкой не теряем: он становится пунктом списка (там может быть исходник).
  const linked = [...zone.matchAll(/<p>([\s\S]*?)<\/p>/g)]
    .filter((p) => /href=/.test(p[1]))
    .map((p) => `<li>${p[1].trim()}</li>\n`)
    .join("");
  const bare = zone.replace(/<p>[\s\S]*?<\/p>\s*/g, "").replace(/<(\/?)ol>/g, "<$1ul>");
  if (!/<ul>/.test(bare) && !linked) return html;
  // Источники абзацами без списка (kafka 546, 740, 767) — тоже в список.
  const fixed = /<ul>/.test(bare)
    ? bare.replace(
        /(<ul>[\s\S]*?)<\/ul>/,
        (_l, body: string) =>
          `${body.replace(/\n\s*\n/g, "\n").replace(/\n?$/, "\n")}${linked}</ul>`,
      )
    : `<ul>\n${linked}</ul>\n${bare.trimStart()}`;
  return `${html.slice(0, m.index)}<h2>Референсные ссылки</h2>\n${fixed.trimStart()}${next < 0 ? "" : rest.slice(next)}`;
}

// Куски, где двоеточие не считается (как в body_colons линтера) или трогать нельзя.
const COLON_SKIP =
  /(<pre[\s\S]*?<\/pre>|<table[\s\S]*?<\/table>|<h[1-6]>[\s\S]*?<\/h[1-6]>|<a\b[\s\S]*?<\/a>|<code>[\s\S]*?<\/code>|\[[a-z_]+[^\]]*\]|<[^>]+>)/;

/**
 * Двоеточие в тексте при лимите 0. Кодом чиним два надёжных случая: «надёжно: в свободном
 * режиме» → «надёжно. В свободном режиме»; «<code>fromBeginning</code>: true» → « = true».
 * Остальное (двоеточие перед заглавной, латиницей) оставляем правке: там нужна переформулировка.
 */
export function bodyColons(html: string): string {
  return html
    .split(COLON_SKIP)
    .map((part, i, all) => {
      if (i % 2) return part;
      let out = part.replace(/:\s+([а-яё])/g, (_m, c: string) => `. ${c.toUpperCase()}`);
      if (/<\/code>$/.test(all[i - 1] ?? ""))
        out = out.replace(/^:\s+(true|false|null|-?\d[\d.]*)\b/, " = $1");
      return out;
    })
    .join("");
}

export function tableLayout(html: string): string {
  return html.replace(/<table>([\s\S]*?)<\/table>/g, (_m, body: string) => {
    const clean = body
      .replace(/<wbr>/g, "")
      .replace(/<(t[hd]|col)\b([^>]*?)\s+style="[^"]*"/g, "<$1$2")
      .replace(/<colgroup>[\s\S]*?<\/colgroup>/g, "");
    const rows = [...clean.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)].map((r) =>
      [...r[1].matchAll(/<(t[hd])\b([^>]*)>([\s\S]*?)<\/\1>/g)].map((c) => ({
        attrs: c[2],
        text: cellText(c[3]),
      })),
    );
    const spans = rows.some((r) => r.some((c) => /\bcolspan=/.test(c.attrs)));
    const body0 = rows.slice(/<thead>/.test(clean) ? 1 : 0);
    const shares = spans
      ? []
      : columnShares((body0.length ? body0 : rows).map((r) => r.map((c) => c.text)));
    let row = -1;
    const out = clean.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/g, (tr) => {
      row++;
      let col = -1;
      return tr.replace(
        /<(t[hd])\b([^>]*)>([\s\S]*?)<\/\1>/g,
        (_c, tag: string, attrs: string, inner: string) => {
          col++;
          const width = row === 0 && shares.length ? `width:${shares[col]}%;` : "";
          return `<${tag}${attrs} style="${width}text-align:left">${breakLong(inner)}</${tag}>`;
        },
      );
    });
    return `<table>${out}</table>`;
  });
}

export function unescapeHtml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export type Parsed = { files: Map<string, string>; outputs: string[] };

/** Имя файла из первой строки-комментария; после shebang `#!` — из второй (run.sh модели так и пишет). */
function fileName(body: string): string | undefined {
  const [first, second = ""] = body.split("\n", 2);
  return (first.startsWith("#!") ? second : first).match(FILE_COMMENT)?.[1];
}

/** Файлы и места вывода по порядку. Повтор имени файла — последний блок. */
export function parseArticle(html: string): Parsed {
  const files = new Map<string, string>();
  const outputs: string[] = [];
  const filled = new Map<number, string>();
  for (const m of html.matchAll(FILLED)) filled.set(m.index + m[0].indexOf("<pre"), m[1]);
  for (const m of html.matchAll(PRE)) {
    const slot = filled.get(m.index);
    if (slot) {
      if (!outputs.includes(slot)) outputs.push(slot);
      continue;
    }
    const body = unescapeHtml(m[2]);
    const out = body.match(OUTPUT);
    if (m[1] === "generic" && out) {
      if (!outputs.includes(out[1])) outputs.push(out[1]);
      continue;
    }
    const name = fileName(body);
    if (name) files.set(name, body.endsWith("\n") ? body : `${body}\n`);
  }
  return { files, outputs };
}

/** Длинный вывод сокращается только целыми строками, с пометкой о пропуске (Style Guide п. 9). */
export function clip(text: string, maxLines = MAX_OUTPUT_LINES): string {
  const lines = text.replace(/\n+$/, "").split("\n");
  if (lines.length <= maxLines) return lines.join("\n");
  const head = Math.floor((maxLines * 2) / 3);
  const tail = Math.floor(maxLines / 3);
  return [
    ...lines.slice(0, head),
    `… (пропущено строк: ${lines.length - head - tail})`,
    ...lines.slice(-tail),
  ].join("\n");
}

/** Вставляет настоящий вывод на место «[[output ИМЯ]]» или в уже помеченное место; вывод экранируется. */
export function setOutputs(html: string, outputs: Record<string, string>): string {
  const block = (name: string) =>
    `<!-- output ${name} -->\n<pre class="EnlighterJSRAW" data-enlighter-language="generic">${escapeHtml(clip(outputs[name]))}</pre>`;
  const refilled = html.replace(FILLED, (whole, name: string) =>
    name in outputs ? block(name) : whole,
  );
  return refilled.replace(PRE, (whole, lang: string, raw: string) => {
    const out = unescapeHtml(raw).match(OUTPUT);
    if (lang !== "generic" || !out || !(out[1] in outputs)) return whole;
    return block(out[1]);
  });
}

/** Вставленный вывод по меткам: после правки текста он возвращается как был, модель его не меняет. */
export function outputsOf(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of html.matchAll(
    /<!-- output ([\w./-]+) -->\n<pre class="EnlighterJSRAW" data-enlighter-language="generic">([\s\S]*?)<\/pre>/g,
  )) {
    out[m[1]] = unescapeHtml(m[2]);
  }
  return out;
}

/** Подменяет код файла (починка после падения прогона): блок с тем же именем в первой строке. */
export function setFile(html: string, name: string, body: string): string {
  return html.replace(PRE, (whole, lang: string, raw: string) => {
    if (fileName(unescapeHtml(raw)) !== name) return whole;
    return `<pre class="EnlighterJSRAW" data-enlighter-language="${lang}">${escapeHtml(body.replace(/\n+$/, ""))}</pre>`;
  });
}

/** Ответ модели «=====ARTICLE===== … =====META===== …» → два файла. */
export function splitAnswer(text: string): { article: string; meta: string } {
  const a = text.indexOf("=====ARTICLE=====");
  const m = text.indexOf("=====META=====");
  if (a < 0 || m < a) throw new Error("в ответе нет разделов =====ARTICLE===== и =====META=====");
  // DeepSeek иногда обрывает ответ разметкой вызова инструмента: meta без SEO, статья без вывода
  // (kafka 740, 03.12). Такой ответ — брак генерации, а не повод для правок.
  if (/｜DSML｜|<｜tool/.test(text))
    throw new Error("в ответе разметка вызова инструмента (｜DSML｜)");
  return { article: text.slice(a + 17, m).trim(), meta: text.slice(m + 14).trim() };
}
