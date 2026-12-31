// Markdown of an agent, a ticket or a person, read into a small tree. The text is not trusted, so the reader has three
// rules that a library does not give together:
// - nothing is lost: what it does not know (HTML, comments, addresses that are not http) stays in the tree as text;
// - the time grows with the length of the text and not faster, and depth and size have a limit;
// - when a sign can be part of a path, a name or a sum, it stays a sign.

export type Inline =
  | { t: "text"; s: string }
  | { t: "code"; s: string }
  | { t: "strong" | "em" | "del"; c: Inline[] }
  // href is what the browser opens. Undefined in the place of c: the address stands alone in the text.
  // raw: the address as it is written, where the browser writes it in another way.
  | { t: "link"; href: string; raw?: string; c?: Inline[]; title?: string }
  | { t: "image"; alt: string; src: string; title?: string };

export type Align = "left" | "right" | "center" | undefined;
// sign: what stood before the text, as "2." or "- [x]".
export type Item = { task?: boolean; value?: number; sign: string; b: Block[] };

export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "h"; level: number; c: Inline[] }
  // open: the fence has no end yet, as in a text that still grows.
  | { t: "code"; lang: string; s: string; open: boolean }
  | { t: "quote"; b: Block[] }
  | { t: "list"; ordered: boolean; loose: boolean; items: Item[] }
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { t: "hr" }
  // Past a limit: the rest of the text as it is written.
  | { t: "raw"; s: string };

export const MAX_TEXT = 256 * 1024;
export const MAX_NODES = 20_000;
export const MAX_DEPTH = 8;
const MAX_ADDRESS = 2048;

type Budget = { left: number };

export function parseMarkdown(text: string): Block[] {
  const source = text.replace(/\r\n?/g, "\n");
  const blocks = read(source);
  // A fault of this reader must never hide a word: then the person gets the text as it is written.
  return sameWords(source, wordsOf(blocks)) ? blocks : [{ t: "raw", s: source }];
}

// Without the check: only for the test that looks for such a fault.
export function read(source: string): Block[] {
  const budget = { left: MAX_NODES };
  if (source.length <= MAX_TEXT) return blocksOf(source.split("\n"), 0, budget);
  const cut = source.lastIndexOf("\n", MAX_TEXT);
  const at = cut > 0 ? cut : MAX_TEXT;
  return [...blocksOf(source.slice(0, at).split("\n"), 0, budget), { t: "raw", s: source.slice(at).replace(/^\n/, "") }];
}

export function parseInline(text: string): Inline[] {
  const nodes = inlineOf(text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text, { left: MAX_NODES }).concat(text.length > MAX_TEXT ? [{ t: "text", s: text.slice(MAX_TEXT) }] : []);
  const words: string[] = [];
  inlineWords(nodes, words);
  return sameWords(text, words.join("\n")) ? nodes : [{ t: "text", s: text }];
}

function inlineWords(nodes: readonly Inline[], out: string[]): void {
  for (const n of nodes) {
    if (n.t === "text" || n.t === "code") out.push(n.s);
    else if (n.t === "image") out.push(n.alt, n.src, n.title ?? "");
    else {
      if (n.c) inlineWords(n.c, out);
      if (n.t === "link") out.push(n.raw ?? n.href, n.title ?? "");
    }
  }
}

// Everything the tree holds, in the order of the source.
export function wordsOf(blocks: readonly Block[]): string {
  const out: string[] = [];
  const walk = (list: readonly Block[]) => {
    for (const b of list) {
      if (b.t === "p" || b.t === "h") inlineWords(b.c, out);
      else if (b.t === "code") out.push(b.lang, b.s);
      else if (b.t === "raw") out.push(b.s);
      else if (b.t === "quote") walk(b.b);
      else if (b.t === "table") for (const row of [b.head, ...b.rows]) for (const cell of row) inlineWords(cell, out);
      else if (b.t === "list")
        for (const item of b.items) {
          out.push(item.sign);
          walk(item.b);
        }
    }
  };
  walk(blocks);
  return out.join("\n");
}

// The signs that a look can stand for. Every other character of the source has to be in the result.
const LOOK = new Set([...'#>*_~`|-+=:[]()!<"\'\\'].map((c) => c.charCodeAt(0)));
const counts = (code: number) => (code < 128 ? code > 32 && !LOOK.has(code) : !/\s/.test(String.fromCharCode(code)));

export function sameWords(source: string, result: string): boolean {
  let j = 0;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (!counts(code)) continue;
    while (j < result.length && !counts(result.charCodeAt(j))) j++;
    if (j >= result.length || result.charCodeAt(j) !== code) return false;
    j++;
  }
  return true;
}

// Whether the page shows this text in another way than it is written. line: it stands in one line, as in a title.
export function hasMarkup(text: string, line = false): boolean {
  const end = text.trimEnd();
  const plain = (nodes: readonly Inline[]) => nodes.every((n) => n.t === "text" || (n.t === "link" && n.c === undefined && n.raw === undefined));
  // The page draws several spaces, and a tab, as one space.
  if (/ {2}|\t/.test(end) || end !== end.trimStart()) return true;
  if (line) {
    const nodes = parseInline(end);
    return end.includes("\n") || !plain(nodes) || textOf(nodes) !== end;
  }
  const blocks = parseMarkdown(end);
  if (blocks.length === 1 && blocks[0]?.t === "raw") return false;
  return !blocks.every((b) => b.t === "p" && plain(b.c)) || blocks.map((b) => (b.t === "p" ? textOf(b.c) : "")).join("\n\n") !== end;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const MARKER = /^( *)([-*+]|\d{1,9}[.)])(?= |$)/;
const TASK = /^\[([ xX])\] /;

const indentOf = (line: string): number => {
  let n = 0;
  while (line[n] === " ") n++;
  return n;
};
const blank = (line: string) => line.trim() === "";

function isRule(line: string): boolean {
  const s = line.replace(/\s/g, "");
  const c = s[0];
  if (s.length < 3 || indentOf(line) > 3 || (c !== "-" && c !== "*" && c !== "_")) return false;
  for (const x of s) if (x !== c) return false;
  return true;
}

const isHeading = (line: string) => /^ {0,3}#{1,6}(?: |$)/.test(line);
const isQuote = (line: string) => /^ {0,3}>/.test(line);

function fenceOf(line: string): { sign: string; info: string } | null {
  const sign = FENCE.exec(line)?.[1];
  if (sign === undefined) return null;
  const info = line.slice(line.indexOf(sign) + sign.length).trim();
  return sign[0] === "`" && info.includes("`") ? null : { sign, info };
}

function cellsOf(line: string): string[] {
  const s = line.trim();
  const cells: string[] = [];
  let from = s[0] === "|" ? 1 : 0;
  for (let i = from; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === "|") {
      cells.push(s.slice(from, i).trim());
      from = i + 1;
    }
  }
  if (from < s.length) cells.push(s.slice(from).trim());
  return cells;
}

function alignsOf(line: string | undefined): Align[] | null {
  if (line === undefined || !line.includes("-") || !/^[\s|:-]+$/.test(line)) return null;
  const cells = cellsOf(line);
  if (cells.length === 0 || !cells.every((c) => /^:?-+:?$/.test(c))) return null;
  return cells.map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : c.startsWith(":") ? "left" : undefined));
}

const tableAt = (lines: readonly string[], i: number): Align[] | null => {
  const line = lines[i] ?? "";
  if (!line.includes("|")) return null;
  const align = alignsOf(lines[i + 1]);
  return align !== null && align.length === cellsOf(line).length ? align : null;
};

// Whether a line ends the paragraph above it.
function interrupts(lines: readonly string[], i: number): boolean {
  const line = lines[i] ?? "";
  if (fenceOf(line) !== null || isHeading(line) || isQuote(line) || isRule(line)) return true;
  const m = MARKER.exec(line);
  if (m && (m[1]?.length ?? 0) <= 3 && line.length > m[0].length + 1 && !/^(?!1[.)])\d/.test(m[2] ?? "")) return true;
  return tableAt(lines, i) !== null;
}

function blocksOf(lines: readonly string[], depth: number, budget: Budget): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (blank(line)) {
      i++;
      continue;
    }
    if (budget.left <= 0 || depth > MAX_DEPTH) {
      out.push({ t: "raw", s: lines.slice(i).join("\n").trimEnd() });
      break;
    }
    budget.left--;
    const fence = fenceOf(line);
    if (fence) {
      const indent = indentOf(line);
      const body: string[] = [];
      let open = true;
      for (i++; i < lines.length; i++) {
        const next = lines[i] ?? "";
        const end = next.trim();
        if (end.length >= fence.sign.length && end[0] === fence.sign[0] && indentOf(next) <= 3 && end === end[0]?.repeat(end.length)) {
          open = false;
          i++;
          break;
        }
        body.push(next.slice(Math.min(indentOf(next), indent)));
      }
      out.push({ t: "code", lang: fence.info, s: body.join("\n"), open });
      continue;
    }
    if (isHeading(line)) {
      const s = line.trim();
      const level = /^#+/.exec(s)?.[0].length ?? 1;
      let to = s.length;
      while (to > level && s[to - 1] === "#") to--;
      const body = to < s.length && s[to - 1] !== " " ? s.slice(level) : s.slice(level, to);
      out.push({ t: "h", level, c: inlineOf(body.trim(), budget) });
      i++;
      continue;
    }
    if (isRule(line)) {
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (isQuote(line)) {
      const body: string[] = [];
      for (; i < lines.length && isQuote(lines[i] ?? ""); i++) body.push((lines[i] ?? "").replace(/^ {0,3}> ?/, ""));
      out.push({ t: "quote", b: blocksOf(body, depth + 1, budget) });
      continue;
    }
    const marker = MARKER.exec(line);
    if (marker && (marker[1]?.length ?? 0) <= 3) {
      const list = listAt(lines, i, depth, budget);
      out.push(list.block);
      i = list.end;
      continue;
    }
    const align = tableAt(lines, i);
    if (align) {
      const row = (l: string) => cellsOf(l).map((c) => (budget.left--, inlineOf(c, budget, true)));
      const head = row(line);
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && budget.left > 0; i++) {
        const next = lines[i] ?? "";
        if (blank(next) || !next.includes("|")) break;
        rows.push(row(next));
      }
      out.push({ t: "table", align, head, rows });
      continue;
    }
    if (indentOf(line) >= 4) {
      const body: string[] = [];
      for (; i < lines.length && (blank(lines[i] ?? "") || indentOf(lines[i] ?? "") >= 4); i++) body.push((lines[i] ?? "").slice(4));
      out.push({ t: "code", lang: "", s: body.join("\n").trimEnd(), open: false });
      continue;
    }
    const from = i;
    let done = false;
    for (i++; i < lines.length && !blank(lines[i] ?? ""); i++) {
      const under = i === from + 1 ? /^ {0,3}(={3,}|-{3,}) *$/.exec(lines[i] ?? "")?.[1] : undefined;
      if (under !== undefined) {
        out.push({ t: "h", level: under[0] === "=" ? 1 : 2, c: inlineOf(line.trim(), budget) });
        done = true;
        i++;
        break;
      }
      if (interrupts(lines, i)) break;
    }
    if (!done) out.push({ t: "p", c: inlineOf(lines.slice(from, i).join("\n").trim(), budget) });
  }
  return out;
}

const orderedMarker = (sign: string) => sign.length > 1;

function listAt(lines: readonly string[], start: number, depth: number, budget: Budget): { block: Block; end: number } {
  const first = MARKER.exec(lines[start] ?? "");
  const kind = first?.[2]?.at(-1) ?? "-";
  const base = first?.[1]?.length ?? 0;
  const items: { value: number; sign: string; lines: string[] }[] = [];
  let loose = false;
  let i = start;
  let content = 0;
  let gap = false;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (blank(line)) {
      gap = true;
      items.at(-1)?.lines.push("");
      i++;
      continue;
    }
    const m = MARKER.exec(line);
    const at = indentOf(line);
    if (m && at < base + 2 && at < Math.max(content, base + 2) && !isRule(line)) {
      if (m[2]?.at(-1) !== kind) break;
      if (gap && items.length > 0) loose = true;
      const spaces = indentOf(line.slice(m[0].length));
      const pad = spaces === 0 || spaces > 4 ? 1 : spaces;
      content = m[0].length + pad;
      items.push({ value: Number.parseInt(m[2] ?? "", 10), sign: m[2] ?? "", lines: [line.slice(content)] });
    } else if (at >= Math.min(content, base + 2)) {
      // Two spaces are enough for a line under a number: many write it so.
      items.at(-1)?.lines.push(line.slice(Math.min(at, content)));
    } else if (!gap && !interrupts(lines, i)) {
      items.at(-1)?.lines.push(line.slice(at));
    } else break;
    gap = false;
    i++;
  }
  const same = items.every((x) => x.value === items[0]?.value);
  return {
    end: i,
    block: {
      t: "list",
      ordered: orderedMarker(first?.[2] ?? "-"),
      loose,
      items: items.map((item, n) => {
        const task = TASK.exec(item.lines[0] ?? "")?.[1];
        if (task !== undefined) item.lines[0] = (item.lines[0] ?? "").slice(4);
        budget.left--;
        return {
          ...(task === undefined ? {} : { task: task !== " " }),
          ...(Number.isNaN(item.value) ? {} : { value: same ? item.value + n : item.value }),
          sign: task === undefined ? item.sign : `${item.sign} [${task}]`,
          b: blocksOf(item.lines, depth + 1, budget),
        };
      }),
    },
  };
}

// The address a browser would open, or undefined when it is not one that a person can read as such.
export function safeHref(raw: string): string | undefined {
  if (raw.length > MAX_ADDRESS || !/^https?:\/\/[^\\\s]+$/i.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    // A name before the host makes "https://github.com@example.net" look like another place.
    return url.username === "" && url.password === "" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const PUNCTUATION = /[!-/:-@[-`{-~\p{P}\p{S}]/u;
const WORD = /[\p{L}\p{N}]/u;

type Sign = "*" | "_" | "~";
type Opener = { at: number; n: number };
type Bracket = { at: number; image: boolean };

// A backslash that disappears can change a path, a pattern or a command, and one too many is only ugly. So it goes only
// where nothing but Markdown writes it: before a sign that would open a block at the start of a line, as in "1\. " or
// "\# ", and before the line between two cells of a table. Everywhere else it stays, and the sign after it is text.
function escapeOnly(s: string, i: number, cell: boolean): boolean {
  const next = s[i + 1];
  if (cell && next === "|") return true;
  if (s[i + 2] !== " ") return false;
  const before = (i <= 13 ? "\n" : "") + s.slice(Math.max(0, i - 13), i);
  return next === "." || next === ")" ? /\n {0,3}\d{1,9}$/.test(before) : (next === "#" || next === ">" || next === "-" || next === "+" || next === "*") && /\n {0,3}$/.test(before);
}

const linkOf = (href: string, raw: string): Extract<Inline, { t: "link" }> => ({ t: "link", href, ...(href === raw ? {} : { raw }) });

function inlineOf(s: string, budget: Budget, cell = false): Inline[] {
  const nodes: Inline[] = [];
  const deep: number[] = [];
  const openers: Record<Sign, Opener[]> = { "*": [], _: [], "~": [] };
  const brackets: Bracket[] = [];
  const lastBracket = s.lastIndexOf("]");
  const lastParen = s.lastIndexOf(")");
  let ticks: Map<number, number[]> | undefined;
  let buffer = "";

  const push = (node: Inline, depth = 0) => {
    nodes.push(node);
    deep.push(depth);
    budget.left--;
  };
  const flush = () => {
    if (buffer !== "") push({ t: "text", s: buffer });
    buffer = "";
  };
  const forget = (at: number) => {
    for (const list of Object.values(openers)) while ((list.at(-1)?.at ?? -1) >= at) list.pop();
    while ((brackets.at(-1)?.at ?? -1) >= at) brackets.pop();
  };
  const depthFrom = (at: number) => {
    let max = 0;
    for (let k = at; k < deep.length; k++) max = Math.max(max, deep[k] ?? 0);
    return max;
  };
  const take = (at: number): Inline[] => {
    deep.length = at;
    return nodes.splice(at);
  };

  // The end of a code span: the next run of as many backticks.
  const closing = (from: number, n: number): number => {
    if (ticks === undefined) {
      ticks = new Map();
      for (const m of s.matchAll(/`+/g)) {
        const list = ticks.get(m[0].length) ?? [];
        list.push(m.index);
        ticks.set(m[0].length, list);
      }
      for (const list of ticks.values()) list.reverse();
    }
    const list = ticks.get(n);
    while (list && (list.at(-1) ?? Infinity) < from) list.pop();
    return list?.at(-1) ?? -1;
  };

  let i = 0;
  while (i < s.length) {
    if (budget.left <= 0) {
      buffer += s.slice(i);
      break;
    }
    const c = s[i] ?? "";
    const next = s[i + 1] ?? "";
    if (c === "\\" && next !== "" && /[!-/:-@[-`{-~]/.test(next)) {
      buffer += escapeOnly(s, i, cell) ? next : c + next;
      i += 2;
    } else if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      const end = closing(i + n, n);
      if (end < 0) buffer += s.slice(i, i + n);
      else {
        flush();
        const code = s.slice(i + n, end).replace(/\n/g, " ");
        push({ t: "code", s: code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "" ? code.slice(1, -1) : code });
      }
      i = end < 0 ? i + n : end + n;
    } else if (c === "*" || c === "_" || c === "~") {
      let n = 1;
      while (s[i + n] === c) n++;
      flush();
      // The dot of a file name joins like a letter: "__init__.py".
      const after = c === "_" && s[i + n] === "." && WORD.test(s[i + n + 1] ?? "") ? "x" : (s[i + n] ?? " ");
      signs(c, n, s[i - 1] ?? " ", after);
      i += n;
    } else if ((c === "[" || (c === "!" && next === "[")) && i < lastBracket) {
      flush();
      brackets.push({ at: nodes.length, image: c === "!" });
      push({ t: "text", s: c === "!" ? "![" : "[" });
      i += c === "!" ? 2 : 1;
    } else if (c === "]" && brackets.length > 0) {
      const bracket = brackets.pop() as Bracket;
      const target = next === "(" && i < lastParen ? targetAt(s, i + 2) : null;
      const href = target === null ? undefined : safeHref(target.address);
      flush();
      if (target !== null && (bracket.image || href !== undefined) && depthFrom(bracket.at) < MAX_DEPTH) {
        const depth = depthFrom(bracket.at) + 1;
        const label = withoutLinks(take(bracket.at).slice(1));
        forget(bracket.at);
        const title = target.title === undefined ? {} : { title: target.title };
        if (bracket.image) push({ t: "image", alt: textOf(label), src: target.address, ...title });
        else push({ ...linkOf(href ?? "", target.address), ...(label.length === 0 ? {} : { c: label }), ...title }, depth);
        i = target.end;
      } else {
        buffer += "]";
        i++;
      }
    } else if (c === "<" && /^<https?:\/\//i.test(s.slice(i, i + 9))) {
      const end = s.indexOf(">", i);
      const href = end < 0 || end - i > MAX_ADDRESS ? undefined : safeHref(s.slice(i + 1, end));
      if (href === undefined) {
        buffer += c;
        i++;
      } else {
        flush();
        push(linkOf(href, s.slice(i + 1, end)));
        i = end + 1;
      }
    } else if ((c === "h" || c === "H") && !WORD.test(s[i - 1] ?? " ") && /^https?:\/\//i.test(s.slice(i, i + 8))) {
      const raw = bareAddress(s, i, brackets.length > 0);
      const href = safeHref(raw);
      if (href === undefined) buffer += raw;
      else {
        flush();
        push(linkOf(href, raw));
      }
      i += raw.length;
    } else {
      buffer += c;
      i++;
    }
  }
  flush();
  return merge(nodes);

  function signs(c: Sign, count: number, before: string, after: string) {
    let n = count;
    const spaceBefore = /\s/.test(before);
    const spaceAfter = /\s/.test(after);
    const punctBefore = PUNCTUATION.test(before);
    const punctAfter = PUNCTUATION.test(after);
    const left = !spaceAfter && (!punctAfter || spaceBefore || punctBefore);
    const right = !spaceBefore && (!punctBefore || spaceAfter || punctAfter);
    const inWord = WORD.test(before) && WORD.test(after);
    // "a_b_c", "2*3*4", "src/*.js and test/*.js": the sign belongs to the name.
    const opens = left && !(inWord && (c === "_" || n === 1)) && !/[./,;:)]/.test(after) && !(c === "_" && right && !punctBefore);
    const closes = right && !(inWord && (c === "_" || n === 1)) && before !== "/" && !(c === "_" && left && !punctAfter);
    const least = c === "~" ? 2 : 1;
    const list = openers[c];
    const floor = brackets.at(-1)?.at ?? -1;
    while (closes && n >= least) {
      const opener = list.at(-1);
      if (opener === undefined || opener.at < floor) break;
      const inner = depthFrom(opener.at + 1);
      if (opener.at === nodes.length - 1 || inner >= MAX_DEPTH) break;
      const use = c === "~" || (n >= 2 && opener.n >= 2) ? 2 : 1;
      const children = take(opener.at + 1);
      forget(opener.at + 1);
      opener.n -= use;
      n -= use;
      if (opener.n < least && opener.n === 0) {
        list.pop();
        take(opener.at);
        forget(opener.at);
      } else (nodes[opener.at] as { s: string }).s = c.repeat(opener.n);
      push({ t: c === "~" ? "del" : use === 2 ? "strong" : "em", c: merge(children) }, inner + 1);
    }
    if (n === 0) return;
    if (opens && n >= least && !(c === "~" && n > 2)) list.push({ at: nodes.length, n });
    push({ t: "text", s: c.repeat(n) });
  }
}

// Signs that found no partner are text again.
function merge(nodes: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const node of nodes) {
    const last = out.at(-1);
    if (node.t === "text" && last?.t === "text") out[out.length - 1] = { t: "text", s: last.s + node.s };
    else out.push(node.t === "link" && node.c ? { ...node, c: merge(node.c) } : node);
  }
  return out;
}

// An address in the name of a link is only a name: one link, one target.
const withoutLinks = (nodes: Inline[]): Inline[] =>
  nodes.map((n) => (n.t === "link" ? { t: "text", s: textOf([n]) } : n.t === "strong" || n.t === "em" || n.t === "del" ? { ...n, c: withoutLinks(n.c) } : n));

function targetAt(s: string, from: number): { address: string; title?: string; end: number } | null {
  let i = from;
  let address: string;
  const limit = Math.min(s.length, from + MAX_ADDRESS);
  if (s[i] === "<") {
    const start = ++i;
    while (i < limit && s[i] !== ">" && s[i] !== "<" && s[i] !== "\n") i++;
    if (s[i] !== ">") return null;
    address = s.slice(start, i++);
  } else {
    let depth = 0;
    const start = i;
    for (; i < limit; i++) {
      const c = s[i] ?? "";
      if (c === "(" && ++depth > MAX_DEPTH) return null;
      if (c === ")" && depth-- === 0) break;
      if (/\s/.test(c)) break;
    }
    address = s.slice(start, i);
  }
  while (i < limit && /\s/.test(s[i] ?? "")) i++;
  if (s[i] === ")") return { address, end: i + 1 };
  const quote = s[i];
  if (quote !== '"' && quote !== "'") return null;
  const start = ++i;
  while (i < limit && s[i] !== quote) i++;
  const title = s.slice(start, i++);
  while (i < limit && /\s/.test(s[i] ?? "")) i++;
  return s[i] === ")" ? { address, title, end: i + 1 } : null;
}

function bareAddress(s: string, from: number, inBrackets: boolean): string {
  let to = from;
  let opened = 0;
  let closed = 0;
  for (; to < s.length && !/[\s<>"`|]/.test(s[to] ?? ""); to++) {
    if (inBrackets && s[to] === "]") break;
    if (s[to] === "(") opened++;
    if (s[to] === ")") closed++;
  }
  for (;;) {
    const c = s[to - 1] ?? "";
    if (c === ")" ? closed <= opened : !/[.,;:!?'*_~\]}]/.test(c)) break;
    if (c === ")") closed--;
    to--;
  }
  return s.slice(from, Math.max(to, from + 1));
}

export function textOf(nodes: readonly Inline[]): string {
  return nodes
    .map((n) => {
      if (n.t === "text" || n.t === "code") return n.s;
      if (n.t === "image") return [n.alt, n.src, n.title].filter(Boolean).join(" ");
      if (n.t === "link") return [n.c && textOf(n.c), n.raw ?? n.href, n.title].filter(Boolean).join(" ");
      return textOf(n.c);
    })
    .join("");
}

// JSON with one entry per line. Only spaces and line breaks change, so no key and no digit can get lost on the way.
export function indentJson(text: string): string | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return null;
  } catch {
    return null;
  }
  let out = "";
  let depth = 0;
  const line = () => `\n${"  ".repeat(Math.min(depth, 40))}`;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? "";
    if (c === '"') {
      const start = i++;
      while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      out += text.slice(start, i + 1);
    } else if (/\s/.test(c)) continue;
    else if (c === "{" || c === "[") {
      let j = i + 1;
      while (/\s/.test(text[j] ?? "")) j++;
      if (text[j] === "}" || text[j] === "]") {
        out += c + text[j];
        i = j;
      } else {
        depth++;
        out += c + line();
      }
    } else if (c === "}" || c === "]") {
      depth--;
      out += line() + c;
    } else if (c === ",") out += c + line();
    else out += c === ":" ? ": " : c;
  }
  return out;
}
