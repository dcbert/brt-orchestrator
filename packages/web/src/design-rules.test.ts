import { readdirSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { sourceFile } from "@brt/testkit/sources";

// Every source file of the pages, the shared page parts and the primitives follows docs/development/ui-design.md.
const filesIn = (dir: string, type = /\.tsx?$/): string[] =>
  readdirSync(new URL(`./${dir}`, import.meta.url), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesIn(`${dir}/${e.name}`, type) : type.test(e.name) && !e.name.includes(".test.") ? [`${dir}/${e.name}`] : [],
  );
// A file under ui/ is named by its base name, so its folder does not matter.
const at = (name: string): string => relative(fileURLToPath(new URL(".", import.meta.url)), sourceFile("web", name));
const PAGES = [...filesIn("ui"), ...filesIn("components/app"), "App.tsx", "scene/fleet/FleetScene.tsx", "status/line.ts"];
const PRIMITIVES = filesIn("components/ui");
const STYLES = ["styles.css", ...filesIn("scene", /\.css$/)];
const FILES = [...PAGES, ...PRIMITIVES];

// Real exceptions, each with its reason. Nothing else is left out of a rule.
const OPACITY_ALLOWED: Record<string, string> = {
  [at("confirm.tsx")]: "fades a confirm control that is aria-disabled until its step is ready; a disabled control may fade",
};
const GRADIENT_ALLOWED: Record<string, string> = {
  "styles.css": "the stage light: one soft pass that says the current stage just did something",
};
const ROUND_ALLOWED: Record<string, string> = {
  [at("ProjectSwitcher.tsx")]: "the mark of a project is a dot, so that it is not taken for the square of a state",
  [at("ProjectsSection.tsx")]: "the mark of a project",
  [at("ProjectRows.tsx")]: "the mark of a project",
  "components/ui/switch.tsx": "the shape everybody knows for a switch",
};
const CORNER_ALLOWED: Record<string, string> = {
  "components/app/line.tsx": "a station of 8 px needs a smaller corner than sm, and a large one a corner that grows with it",
};
const FONT_SIZE_ALLOWED: Record<string, string> = {
  [at("GraphView.tsx")]: "a node is drawn at a fraction of its size when the graph is far away, so its text is larger there",
};
// The only places where a run or a change is approved, delivered or merged. "Checks passed" is not one of them.
const GREEN_ALLOWED: Record<string, string> = {
  "components/app/mark.tsx": "the mark itself",
  [at("state.tsx")]: "a delivered run",
  "scene/fleet/FleetScene.tsx": "a delivered run",
};
const read = (file: string) => readFileSync(new URL(`./${file}`, import.meta.url), "utf8");

// Components of components/ui whose `title` is a real prop of the component, not an attribute of a DOM element.
const TITLE_PROP: readonly string[] = [];

// The `title` attribute of a DOM element: a tooltip by hover only. It is found on a lowercase element, on a component
// of components/ui (which spreads its props onto an element), in a spread `{...{ title }}`, and in createElement.
function domTitles(source: string): string[] {
  const ui = new Set(
    [...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"[^"]*components\/ui\/[^"]*"/g)].flatMap((m) =>
      (m[1] ?? "").split(",").map((n) => n.trim().split(/\s+as\s+/).at(-1) ?? ""),
    ),
  );
  const out: string[] = [];
  for (const m of source.matchAll(/<([A-Za-z][\w.]*)(?=[\s>/])/g)) {
    const tag = m[1] ?? "";
    if (!/^[a-z]/.test(tag) && !(ui.has(tag) && !TITLE_PROP.includes(tag))) continue;
    let depth = 0;
    let quote: string | null = null;
    for (let i = (m.index ?? 0) + m[0].length; i < source.length; i++) {
      const c = source[i];
      if (quote) {
        if (c === quote && source[i - 1] !== "\\") quote = null;
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
      else if (depth === 0 && /^\stitle\s*=/.test(source.slice(i, i + 12))) out.push(`<${tag} title=`);
    }
  }
  for (const m of source.matchAll(/\{\s*\.\.\.\s*\{[^}]*\btitle\b/g)) out.push(`spread ${m[0]}`);
  for (const m of source.matchAll(/createElement\([^)]*?\{[^}]*\btitle\s*:/g)) out.push(`createElement ${m[0].slice(0, 30)}`);
  return out;
}

const GREEN = /(?:text|bg|border|fill|--color)-approved/;
const STRIPE = /border-[lr]-(?:\[|[2-9])|border-(?:left|right)(?:-width)?:\s*[2-9]/;
const FONT_SIZE = /font-size:\s*[\d.]+(?:px|rem|em)/;

describe("design rules", () => {
  it("cover the pages, the shared page parts and the primitives", () => {
    const pages = ["TopBar.tsx", "RunsPanel.tsx", "Memory.tsx", "NodePanel.tsx", "confirm.tsx", "StatusLine.tsx"].map(at);
    for (const file of [...pages, "components/app/page.tsx", "components/ui/button.tsx"]) expect(FILES).toContain(file);
  });

  it("name in each exception a file that still needs it", () => {
    const needs: [Record<string, unknown>, RegExp][] = [
      [OPACITY_ALLOWED, /(?<![-\w:])opacity-\d+/],
      [GRADIENT_ALLOWED, /gradient/],
      [ROUND_ALLOWED, /rounded-full/],
      [CORNER_ALLOWED, /rounded-\[/],
      [FONT_SIZE_ALLOWED, /fontSize/],
      [GREEN_ALLOWED, GREEN],
    ];
    for (const [list, need] of needs) for (const file of Object.keys(list)) expect(read(file), file).toMatch(need);
  });

  it.each(FILES)("%s uses only the sizes of the type scale", (file) => {
    expect(read(file).match(/(?<![-\w])text-(?:\[\d[^\]]*\]|xs|sm|base|lg|[2-9]?xl)(?![-\w])/g) ?? []).toEqual([]);
    if (!(file in FONT_SIZE_ALLOWED)) expect(read(file)).not.toMatch(/fontSize/);
  });

  it.each(STYLES)("%s sets no size outside the type scale", (file) => {
    expect((read(file).replace(/\.react-flow__attribution \{[^}]*\}/, "").match(FONT_SIZE) ?? [])[0]).toBeUndefined();
  });

  // A colour is a token: it then has a value for both themes, and theme.test.ts knows its contrast.
  it.each([...FILES, ...STYLES.filter((f) => f !== "styles.css")])("%s has no colour of its own", (file) => {
    const source = read(file).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
    expect(source.match(/#[0-9a-f]{6}\b|(?<!\w)(?:rgba?|hsla?|oklch|oklab)\(/gi) ?? []).toEqual([]);
    expect(source.match(/(?<![\w-])(?:bg|text|border|fill|stroke|from|to|via|ring|outline|decoration|divide|shadow)-(?:(?:red|blue|green|amber|yellow|orange|gray|slate|zinc|neutral|stone|emerald|teal|cyan|sky|indigo|violet|purple|pink|rose|fuchsia|lime)-\d+|white|black)(?![\w-])/g) ?? []).toEqual([]);
  });

  // A meaning is a mark or a word. A pale fill or border of its colour says it a second time and makes the page loud.
  it.each(FILES)("%s has no tint of a meaning", (file) => {
    expect(read(file).match(/(?:bg|border|ring|outline)-(?:works|need|failed|approved|destructive)\/[\d[]/g) ?? []).toEqual([]);
  });

  it.each([...FILES, ...STYLES])("%s has no stripe at the side of a row or a box", (file) => {
    expect((read(file).match(STRIPE) ?? [])[0]).toBeUndefined();
  });

  it.each([...FILES, ...STYLES].filter((f) => !(f in GRADIENT_ALLOWED)))("%s has no gradient and no blur", (file) => {
    expect(read(file)).not.toMatch(/gradient|bg-(?:linear|radial|conic)-|backdrop-|blur-|blur\(/);
  });

  it.each(FILES)("%s has only the three corners, and only marks of a project and a switch are round", (file) => {
    if (!(file in ROUND_ALLOWED)) expect(read(file)).not.toMatch(/rounded-full/);
    if (!(file in CORNER_ALLOWED)) expect(read(file).match(/rounded(?:-[trbl]{1,2})?-(?:\[[^\]]+\]|xs|xl|[2-4]xl)/g) ?? []).toEqual([]);
  });

  it.each(FILES.filter((f) => !(f in GREEN_ALLOWED)))("%s does not use green: it is only for approved, delivered or merged", (file) => {
    expect(read(file)).not.toMatch(GREEN);
  });

  it.each(FILES)("%s writes no capitals for decoration", (file) => {
    expect(read(file).match(/(?<![\w-])(?:uppercase|tracking-wid\w+)(?![\w-])/g) ?? []).toEqual([]);
  });

  // One focus mark for everything (styles.css). A field that takes it away must show it on the element around it.
  it.each(FILES)("%s draws no focus ring of its own", (file) => {
    expect(read(file).match(/focus(?:-visible|-within)?:(?:after:)?ring-\S+/g) ?? []).toEqual([]);
  });

  // Opacity lowers the contrast of every text inside; dim with the muted text colours. Disabled controls may fade.
  it.each(PAGES.filter((f) => !(f in OPACITY_ALLOWED)))("%s puts no opacity on text", (file) => {
    expect(read(file).match(/(?<![-\w:])opacity-\d+/g) ?? []).toEqual([]);
  });

  // A fact is never reachable by hover only: a tooltip is a Hint, which also opens on keyboard focus.
  it.each(PAGES)("%s has no title attribute on an element", (file) => {
    expect(domTitles(read(file))).toEqual([]);
  });

  it("finds what the rules forbid", () => {
    for (const bad of ["border-l-4", "border-l-[3px]", "border-left-width: 3px", "border-right: 2px solid"]) expect(bad).toMatch(STRIPE);
    for (const good of ["border-l", "border-l-line", "border-left: 1px solid"]) expect(good).not.toMatch(STRIPE);
    expect("text-approved").toMatch(GREEN);
    expect("font-size: 11.5px").toMatch(FONT_SIZE);
  });

  it("finds a title attribute and leaves the title prop of a component alone", () => {
    expect(domTitles('<span className="x" title={`a ${b}`}>c</span>')).toEqual(["<span title="]);
    expect(domTitles('<button\n  disabled={x > 1}\n  title="why">')).toEqual(["<button title="]);
    expect(domTitles('<EmptyState title="No runs" /><Section title={t}><p>x</p></Section>')).toEqual([]);
    expect(domTitles('<a href="#" title ="x">')).toEqual(["<a title="]);
    expect(domTitles('import { Button } from "../components/ui/button.tsx";\n<Button title="x">')).toEqual(["<Button title="]);
    expect(domTitles('<span {...{ title }}>')).toHaveLength(1);
    expect(domTitles('createElement("span", { className: "x", title: t })')).toHaveLength(1);
  });
});

// What a browser may translate: only the fixed sentences of BRT. A text of an agent, a ticket or a person, a state, a
// count and the name of a button never change (docs/development/ui-design.md).
describe("the translation of the page", () => {
  const all = ["App.tsx", ...filesIn("ui", /\.tsx$/), ...filesIn("components", /\.tsx$/)];

  it("is allowed in one place, for a text without a value", () => {
    expect(all.filter((file) => /translate=("yes"|\{)/.test(read(file)))).toEqual(["components/app/sentence.tsx"]);
    const texts = all.flatMap((file) => [...read(file).matchAll(/<Sentence\b(?:[^>"]|"[^"]*"|=>)*>([\s\S]*?)<\/Sentence>/g)].map((m) => m[1] ?? ""));
    expect(texts.length).toBeGreaterThan(50);
    expect(texts.filter((text) => /[{<]/.test(text))).toEqual([]);
  });

  // Each JSX element of a file, with the elements around it.
  const elements = (file: string): { element: ts.JsxElement; around: string[] }[] => {
    const out: { element: ts.JsxElement; around: string[] }[] = [];
    const visit = (node: ts.Node, around: string[]) => {
      const inside = ts.isJsxElement(node) ? [...around, node.openingElement.tagName.getText()] : around;
      if (ts.isJsxElement(node)) out.push({ element: node, around });
      ts.forEachChild(node, (child) => visit(child, inside));
    };
    visit(ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX), []);
    return out;
  };

  it("is off where a person reads the evidence, decides or deletes", () => {
    const places = all.filter((file) => /^ui\/(evaluate|plan|auto-delivery)\//.test(file) || [at("Pipeline.tsx"), at("Transcript.tsx"), at("ConstraintRow.tsx"), at("Claim.tsx")].includes(file));
    expect(places.length).toBeGreaterThan(30);
    expect(places.filter((file) => /<Sentence\b/.test(read(file)))).toEqual([]);
    const inDialogs = all.flatMap((file) => elements(file).filter(({ element, around }) => element.openingElement.tagName.getText() === "Sentence" && around.some((name) => /Dialog|Guard|Confirm|Popover|Sheet/.test(name))).map(({ element }) => `${file}: ${element.getText()}`));
    expect(inDialogs).toEqual([]);
  });

  // A translator replaces the text by an element, and React cannot find it any more when it changes something beside it.
  it("is allowed outside the app only for a text that is alone in its element", () => {
    const beside = [at("Login.tsx"), at("PageBoundary.tsx"), at("Notice.tsx"), "components/app/unreachable.tsx", "components/app/line.tsx", "components/app/sentence.tsx"].flatMap((file) =>
      elements(file).flatMap(({ element }) => {
        const children = element.children.filter((c) => !(ts.isJsxText(c) && c.containsOnlyTriviaWhiteSpaces) && !(ts.isJsxExpression(c) && c.expression === undefined));
        return children.length > 1 && children.some((c) => ts.isJsxText(c)) ? [`${file}: ${element.getText()}`] : [];
      }),
    );
    expect(beside).toEqual([]);
  });

  it("is off for the app and for everything that opens above it", () => {
    for (const file of ["App.tsx", ...all.filter((file) => /Portal>/.test(read(file)))]) expect(read(file), file).toContain('translate="no"');
    for (const name of ["alert-dialog", "dialog", "sheet", "popover"]) expect(read(`components/ui/${name}.tsx`), name).toContain("<InLayer value={true}>");
  });
});
