import { Square, SquareCheck } from "lucide-react";
import { createContext, createElement, Fragment, memo, useContext, useMemo, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/button.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "../../components/ui/table.tsx";
import { cn } from "../../lib/utils.ts";
import { hasMarkup, indentJson, parseInline, parseMarkdown, textOf, type Align, type Block, type Inline } from "../../markdown/parse.ts";
import { visible } from "../../markdown/visible.ts";
import { languageOfFence, useCodeTokens } from "./highlight.ts";

// Text that an agent, a ticket or a person wrote. It can ask for a look, and never for more: no HTML, no picture that
// loads, no address that is hidden behind another name.

// Off where an address must not be a link: in a line of a control, and in a plan.
const Links = createContext(true);
const Written = createContext(false);
// A person decides on this text: nothing of it waits behind a click.
const Judged = createContext(false);

const FOLD_BLOCKS = 200;
const FOLD_CODE = 24;
const KEEP_CODE = 16;
const KEEP_JSON = 8;

export type Author = "agent" | "reviewer" | "ticket" | "person" | "brt";
const WROTE: Record<Exclude<Author, "brt">, string> = { agent: "Written by the agent", reviewer: "Written by the reviewer", ticket: "From the ticket", person: "Written by a person" };

const SIGNS = /[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}/gu;
const hasWord = (s: string): boolean => /[\p{L}\p{N}]/u.test(s.replace(SIGNS, ""));

// The words of each line, apart for strong text and the rest.
function linesOf(c: readonly Inline[], strong = false, lines = [{ strong: "", rest: "" }]): { strong: string; rest: string }[] {
  const add = (s: string) =>
    s.split("\n").forEach((part, i) => {
      if (i > 0) lines.push({ strong: "", rest: "" });
      const line = lines[lines.length - 1];
      if (line) line[strong ? "strong" : "rest"] += part;
    });
  for (const n of c) {
    if (n.t === "text" || n.t === "code") add(n.s);
    else if (n.t === "image") add(n.alt || n.src);
    else if (n.t === "link" && n.c === undefined) add(n.href);
    else linesOf(n.c ?? [], strong || n.t === "strong", lines);
  }
  return lines;
}

function startsWithTitle(c: readonly Inline[]): boolean {
  const first = linesOf(c).find((line) => hasWord(line.strong) || hasWord(line.rest));
  return first !== undefined && !hasWord(first.rest);
}

// Whether a text brings parts that look like those of the page itself: a title, a line across, a table.
const looksLikePage = (blocks: readonly Block[]): boolean =>
  blocks.some((b) => {
    if (b.t === "h" || b.t === "hr" || b.t === "table") return true;
    if (b.t === "quote") return looksLikePage(b.b);
    if (b.t === "list") return b.items.some((item) => looksLikePage(item.b));
    return b.t === "p" && startsWithTitle(b.c);
  });

// by: who wrote it. size "read": a text a person reads from start to end; "body": a text next to others.
export const Markdown = memo(function Markdown({ text, by, size = "body", links = true, whole = false, className }: { text: string; by: Author; whole?: boolean; size?: "read" | "body"; links?: boolean; className?: string }) {
  const written = useContext(Written);
  const shown = useMemo(() => visible(text.replace(/\r\n?/g, "\n")), [text]);
  const blocks = useMemo(() => (written ? [] : parseMarkdown(shown)), [shown, written]);
  const [all, setAll] = useState(false);
  const judged = useContext(Judged) || whole;
  const cut = !all && !judged && blocks.length > FOLD_BLOCKS * 1.25;
  const framed = useMemo(() => by !== "brt" && looksLikePage(blocks), [blocks, by]);
  const look = cn("min-w-0 max-w-prose break-words", size === "read" ? "text-read" : "text-body", className);
  if (written) return <pre className={cn(look, "font-mono text-body leading-6 whitespace-pre-wrap [overflow-wrap:anywhere]")} data-slot="as-written">{shown}</pre>;
  return (
    <Links.Provider value={links}>
      <Judged.Provider value={judged}>
        <div dir="auto" data-slot="markdown" className={cn(look, framed && "rounded-md border border-line-strong px-4 py-3")}>
          {framed && by !== "brt" && <p data-slot="author" className="mb-2 text-count text-muted">{WROTE[by]}</p>}
          <Blocks blocks={cut ? blocks.slice(0, FOLD_BLOCKS) : blocks} />
          {cut && (
            <Button type="button" variant="link" size="xs" className="mt-3 px-0 text-body" onClick={() => setAll(true)}>
              Show the rest of this text, {(blocks.length - FOLD_BLOCKS).toLocaleString("en")} more parts
            </Button>
          )}
        </div>
      </Judged.Provider>
    </Links.Provider>
  );
});

// One line: a title, a row, a step. It can stand inside a control, so it holds no link and no button.
export const MarkdownLine = memo(function MarkdownLine({ text }: { text: string }) {
  const written = useContext(Written);
  const shown = visible(text);
  return (
    <bdi>
      <Links.Provider value={false}>{written ? <span data-slot="as-written" className="whitespace-pre-wrap">{shown}</span> : <Inlines nodes={parseInline(shown)} />}</Links.Provider>
    </bdi>
  );
});

// Around a text that a person decides on. `texts` are the texts inside: the button is there only when one of them looks
// different from what is written. `lines` are those that stand in one line, as a title.
export function AsWritten({ texts = [], lines = [], children, className }: { texts?: readonly (string | undefined)[]; lines?: readonly (string | undefined)[]; children: ReactNode; className?: string }) {
  const [on, setOn] = useState(false);
  const useful = useMemo(() => texts.some((t) => t !== undefined && hasMarkup(visible(t))) || lines.some((t) => t !== undefined && hasMarkup(visible(t), true)), [texts.join("\u0000"), lines.join("\u0000")]);
  return (
    <div className={className}>
      <Judged.Provider value={true}>
        <Written.Provider value={on && useful}>{children}</Written.Provider>
      </Judged.Provider>
      {useful && (
        <Button type="button" variant="link" size="xs" className="mt-2 px-0 text-body font-normal text-muted" aria-pressed={on} onClick={() => setOn(!on)}>
          {on ? "Show it formatted" : "Show as written"}
        </Button>
      )}
    </div>
  );
}

// For a long page with its own switch: every text inside as it is written, or, for a text that BRT put together, never.
export const WrittenText = Written.Provider;

const GAP: Partial<Record<Block["t"], string>> = { h: "mt-5 first:mt-0", hr: "my-5" };

function Blocks({ blocks, tight = false }: { blocks: readonly Block[]; tight?: boolean }) {
  return blocks.map((block, i) => (
    <div key={i} className={GAP[block.t] ?? (tight ? "mt-1 first:mt-0" : blocks[i - 1]?.t === "h" ? "mt-1.5" : "mt-3 first:mt-0")}>
      <BlockView block={block} tight={tight} />
    </div>
  ));
}

function BlockView({ block, tight }: { block: Block; tight: boolean }): ReactNode {
  switch (block.t) {
    case "p":
      return (
        <p className="whitespace-pre-line">
          <Inlines nodes={block.c} />
        </p>
      );
    case "h":
      return createElement(`h${Math.min(6, block.level + 3)}`, { className: cn("text-muted [&_strong]:text-muted", block.level < 3 ? "font-bold" : "font-semibold") }, <Inlines nodes={block.c} />);
    case "hr":
      return <hr className="border-line" />;
    case "raw":
      return <pre className="font-mono text-body whitespace-pre-wrap [overflow-wrap:anywhere]">{block.s}</pre>;
    case "quote":
      return (
        <blockquote className="border-l border-line-strong pl-4 text-muted">
          <Blocks blocks={block.b} />
        </blockquote>
      );
    case "code":
      return <Code info={block.lang} text={block.s} open={block.open} />;
    case "table":
      return <Grid block={block} />;
    case "list": {
      const items = block.items.map((item, i) => (
        <li key={i} value={block.ordered ? item.value : undefined} className={cn("pl-1", block.loose ? "mt-3 first:mt-0" : "mt-1 first:mt-0", item.task !== undefined && "flex list-none gap-2 pl-0")}>
          {item.task !== undefined && (
            <span className="flex h-lh shrink-0 items-center text-muted">
              {item.task ? <SquareCheck aria-hidden="true" className="size-4" /> : <Square aria-hidden="true" className="size-4" />}
              <span className="sr-only">{item.task ? "Done: " : "Not done: "}</span>
            </span>
          )}
          <div className="min-w-0">
            <Blocks blocks={item.b} tight={!block.loose} />
          </div>
        </li>
      ));
      const look = cn("marker:text-muted", tight ? "pl-5" : block.items.every((i) => i.task !== undefined) ? "" : block.items.length > 99 ? "pl-10" : "pl-6");
      return block.ordered ? <ol className={cn("list-decimal", look)}>{items}</ol> : <ul className={cn("list-disc", look)}>{items}</ul>;
    }
  }
}

const SIDE: Record<NonNullable<Align>, string> = { left: "text-left", right: "text-right", center: "text-center" };

function Grid({ block }: { block: Extract<Block, { t: "table" }> }) {
  // A row with more cells than the head keeps them: a cell that is dropped would be a text nobody sees.
  const columns = Array.from({ length: Math.max(block.head.length, ...block.rows.map((r) => r.length)) }, (_, i) => i);
  const side = (i: number) => {
    const align = block.align[i];
    return align && SIDE[align];
  };
  return (
    <Table className="w-auto min-w-1/2">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          {columns.map((i) => (
            <TableHead key={i} className={cn("h-8 border-line-strong pr-6 pl-0 font-semibold last:pr-0", side(i))}>
              <Inlines nodes={block.head[i] ?? []} />
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {block.rows.map((row, r) => (
          <TableRow key={r} className="hover:bg-transparent">
            {columns.map((i) => (
              <TableCell key={i} className={cn("max-w-80 min-w-16 py-1.5 pr-6 pl-0 align-top whitespace-normal [overflow-wrap:break-word] [&_code]:[overflow-wrap:break-word] last:pr-0", side(i))}>
                <Inlines nodes={row[i] ?? []} />
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function Code({ info, text, open }: { info: string; text: string; open: boolean }) {
  const judged = useContext(Judged);
  const [all, setAll] = useState(false);
  const json = useMemo(() => (info === "" || /^json/i.test(info) ? indentJson(text) : null), [info, text]);
  const source = json ?? text;
  const language = json === null ? languageOfFence(info) : "json";
  const lines = useMemo(() => source.split("\n"), [source]);
  const tokens = useCodeTokens(source, language);
  // A block without an end can hold the rest of the text, so it never folds.
  const folds = !judged && !open && lines.length > FOLD_CODE;
  const shown = folds && !all ? lines.slice(0, json === null ? KEEP_CODE : KEEP_JSON) : lines;
  return (
    <figure className="overflow-hidden rounded-md bg-raised [.bg-raised_&]:bg-canvas">
      {info !== "" && <figcaption className="px-3 pt-2 font-mono text-count text-muted [overflow-wrap:anywhere]">{info}</figcaption>}
      <pre className="overflow-x-auto px-3 py-2 font-mono text-body leading-5 text-fg">
        <code>
          {shown.map((line, i) => (
            <Fragment key={i}>
              {tokens?.[i]?.map((token, k) => (
                <span key={k} style={{ color: token.color }}>
                  {token.content}
                </span>
              )) ?? line}
              {i < shown.length - 1 && "\n"}
            </Fragment>
          ))}
        </code>
      </pre>
      {folds && (
        <div className="px-3 pb-1.5">
          <Button type="button" variant="link" size="xs" className="px-0 text-body" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? "Show less" : `Show all ${lines.length.toLocaleString("en")} lines`}
          </Button>
        </div>
      )}
    </figure>
  );
}

function Inlines({ nodes }: { nodes: readonly Inline[] }): ReactNode {
  return nodes.map((node, i) => <InlineView key={i} node={node} />);
}

function InlineView({ node }: { node: Inline }): ReactNode {
  const links = useContext(Links);
  switch (node.t) {
    case "text":
      return node.s;
    case "code":
      return <code className="rounded-sm bg-raised [.bg-raised_&]:bg-canvas px-1 py-px font-mono text-body text-fg [overflow-wrap:anywhere]">{node.s}</code>;
    case "strong":
      return (
        <strong className="font-semibold text-ink">
          <Inlines nodes={node.c} />
        </strong>
      );
    case "em":
      return (
        <em>
          <Inlines nodes={node.c} />
        </em>
      );
    case "del":
      return (
        <del>
          <Inlines nodes={node.c} />
        </del>
      );
    case "link": {
      const name = node.c && textOf(node.c) !== node.href ? node.c : undefined;
      return (
        <>
          {name && (
            <>
              <Inlines nodes={name} />{" "}
            </>
          )}
          <Address href={links ? node.href : undefined} text={node.href} />
          {node.title !== undefined && <span className="text-muted"> ({node.title})</span>}
        </>
      );
    }
    case "image":
      return (
        <span className="text-muted">
          Picture, not loaded: {node.alt} <Address text={node.src} />
          {node.title !== undefined && ` (${node.title})`}
        </span>
      );
  }
}

// The whole address, in the letters of code and never in those of a link of BRT.
function Address({ href, text }: { href?: string | undefined; text: string }) {
  const look = "font-mono text-body text-muted [overflow-wrap:anywhere]";
  return (
    <bdi className={look}>
      {href === undefined ? (
        text
      ) : (
        <a href={href} target="_blank" rel="noreferrer noopener nofollow" className="underline decoration-dotted underline-offset-2 hover:decoration-solid">
          {text}
        </a>
      )}
    </bdi>
  );
}
