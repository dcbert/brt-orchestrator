import { useEffect, useState } from "react";
import type { DiffLine } from "../../transcript/diff.ts";

// Code colours. Shiki and its grammars load from our own server when the first diff is shown. A token takes its colour
// from a variable of styles.css, set on the element, so both themes and a strict content security policy work.

export type Token = { content: string; color?: string | undefined };

const LANGUAGES: Record<string, () => Promise<unknown>> = {
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  dockerfile: () => import("shiki/langs/dockerfile.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
};

const EXTENSIONS: Record<string, string> = {
  c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp", cs: "csharp", css: "css", go: "go", html: "html", java: "java",
  js: "javascript", cjs: "javascript", mjs: "javascript", json: "json", jsx: "jsx", kt: "kotlin", md: "markdown", php: "php",
  py: "python", rb: "ruby", rs: "rust", sh: "shellscript", bash: "shellscript", sql: "sql", swift: "swift", toml: "toml",
  ts: "typescript", cts: "typescript", mts: "typescript", tsx: "tsx", yml: "yaml", yaml: "yaml",
};

export function languageOf(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (name === "dockerfile") return "dockerfile";
  const dot = name.lastIndexOf(".");
  return dot < 0 ? undefined : EXTENSIONS[name.slice(dot + 1)];
}

// The word after a fence: "js", "ts title=x", "Dockerfile".
export function languageOfFence(info: string): string | undefined {
  const word = /^[\w+#-]*/.exec(info.toLowerCase())?.[0] ?? "";
  return Object.hasOwn(LANGUAGES, word) ? word : Object.hasOwn(EXTENSIONS, word) ? EXTENSIONS[word] : ({ shell: "shellscript", zsh: "shellscript", console: "shellscript", "c++": "cpp", "c#": "csharp", golang: "go" } as Record<string, string>)[word];
}

// Over these a file stays plain: colouring would hold the page.
const MAX_LINES = 20_000;
const MAX_LINE = 2_000;
const BATCH = 500;

async function load() {
  const [{ createHighlighterCore, createCssVariablesTheme }, { createJavaScriptRegexEngine }] = await Promise.all([import("shiki/core"), import("shiki/engine/javascript")]);
  const theme = createCssVariablesTheme({ name: "brt", variablePrefix: "--color-code-" });
  return createHighlighterCore({ themes: [theme], langs: [], engine: createJavaScriptRegexEngine({ forgiving: true }) });
}
let highlighter: ReturnType<typeof load> | undefined;

async function tokenize(lines: readonly string[], language: string, stopped: () => boolean): Promise<Token[][] | undefined> {
  const shiki = await (highlighter ??= load());
  if (!shiki.getLoadedLanguages().includes(language)) await shiki.loadLanguage((await LANGUAGES[language]?.()) as never);
  const out: Token[][] = [];
  let state: ReturnType<typeof shiki.getLastGrammarState> | undefined;
  for (let at = 0; at < lines.length; at += BATCH) {
    // The page stays usable between two batches.
    if (at > 0) await new Promise((resolve) => setTimeout(resolve));
    if (stopped()) return undefined;
    const tokens = shiki.codeToTokensBase(lines.slice(at, at + BATCH).join("\n"), { lang: language, theme: "brt", ...(state ? { grammarState: state } : {}) });
    state = shiki.getLastGrammarState(tokens);
    out.push(...tokens);
  }
  return out;
}

// The colours of each row, by row index; undefined while they load, and for a file that stays plain. The old and the
// new version are read as two texts, so a removed comment does not colour the added lines.
export function useTokens(rows: readonly DiffLine[], path: string): ReadonlyMap<number, Token[]> | undefined {
  const [tokens, setTokens] = useState<{ rows: readonly DiffLine[]; map: ReadonlyMap<number, Token[]> }>();
  useEffect(() => {
    const language = languageOf(path);
    if (language === undefined || rows.length > MAX_LINES || rows.some((r) => r.text.length > MAX_LINE)) return;
    let stopped = false;
    const run = async () => {
      const map = new Map<number, Token[]>();
      for (const skip of ["add", "del"] as const) {
        const side = rows.flatMap((row, i) => (row.kind === skip ? [] : [i]));
        const read = await tokenize(side.map((i) => rows[i]?.text ?? ""), language, () => stopped);
        if (read === undefined) return;
        side.forEach((i, k) => map.set(i, read[k] ?? []));
      }
      if (!stopped) setTokens({ rows, map });
    };
    // Colours are an extra: without them the lines stay plain and complete.
    run().catch(() => {});
    return () => {
      stopped = true;
    };
  }, [rows, path]);
  return tokens?.rows === rows ? tokens.map : undefined;
}

const MAX_FENCE_LINES = 2_000;

// The colours of a block of code in a text. The lines before them stay as they are, so nothing moves when they come.
export function useCodeTokens(text: string, language: string | undefined): readonly Token[][] | undefined {
  const [tokens, setTokens] = useState<{ text: string; lines: Token[][] }>();
  useEffect(() => {
    const lines = text.split("\n");
    if (language === undefined || lines.length > MAX_FENCE_LINES || lines.some((l) => l.length > MAX_LINE)) return;
    let stopped = false;
    tokenize(lines, language, () => stopped)
      .then((read) => {
        if (read !== undefined && !stopped) setTokens({ text, lines: read });
      })
      .catch(() => {});
    return () => {
      stopped = true;
    };
  }, [text, language]);
  return tokens?.text === text ? tokens.lines : undefined;
}
