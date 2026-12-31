export interface JunitSummary {
  // `classname::name` of each test with a failure or error, sorted, without duplicates.
  failing: string[];
  total: number;
  // Neither failed nor skipped.
  passed: number;
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, name: string) => {
    if (name.startsWith("#x")) return safeCodePoint(Number.parseInt(name.slice(2), 16)) ?? whole;
    if (name.startsWith("#")) return safeCodePoint(Number.parseInt(name.slice(1), 10)) ?? whole;
    return ENTITIES[name] ?? whole;
  });
}

function safeCodePoint(code: number): string | null {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : null;
}

function parseAttributes(text: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const pattern = /([^\s=/]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  for (const match of text.matchAll(pattern)) {
    attributes.set(match[1] as string, decodeEntities(match[3] ?? match[4] ?? ""));
  }
  return attributes;
}

interface Element {
  name: string;
  attributes: Map<string, string>;
  failed: boolean;
  skipped: boolean;
}

// Local name without a namespace prefix.
const localName = (name: string): string => name.slice(name.indexOf(":") + 1);

/**
 * A small, tolerant JUnit XML reader: testsuites/testsuite nesting at any depth, attributes in any order and
 * quoting, entities, self-closing testcases, CDATA, comments. Throws when the text is not a JUnit report.
 */
export function parseJunit(xml: string): JunitSummary {
  const stack: Element[] = [];
  const failing = new Set<string>();
  let total = 0;
  let passed = 0;
  let sawSuite = false;
  let at = 0;

  const close = (element: Element) => {
    const parent = stack.at(-1);
    const name = localName(element.name);
    if ((name === "failure" || name === "error") && parent && localName(parent.name) === "testcase") parent.failed = true;
    if (name === "skipped" && parent && localName(parent.name) === "testcase") parent.skipped = true;
    if (name !== "testcase") return;
    total++;
    if (!element.failed && !element.skipped) passed++;
    if (!element.failed) return;
    const suite = [...stack].reverse().find((e) => localName(e.name) === "testsuite");
    const classname = element.attributes.get("classname") || suite?.attributes.get("name") || "";
    const test = element.attributes.get("name") ?? "";
    failing.add(classname ? `${classname}::${test}` : test);
  };

  while (at < xml.length) {
    const open = xml.indexOf("<", at);
    if (open < 0) break;
    if (xml.startsWith("<!--", open)) {
      const end = xml.indexOf("-->", open + 4);
      if (end < 0) throw new Error("unclosed comment");
      at = end + 3;
    } else if (xml.startsWith("<![CDATA[", open)) {
      const end = xml.indexOf("]]>", open + 9);
      if (end < 0) throw new Error("unclosed CDATA section");
      at = end + 3;
    } else if (xml.startsWith("<?", open)) {
      const end = xml.indexOf("?>", open + 2);
      if (end < 0) throw new Error("unclosed processing instruction");
      at = end + 2;
    } else if (xml.startsWith("<!", open)) {
      const end = xml.indexOf(">", open + 2);
      if (end < 0) throw new Error("unclosed declaration");
      at = end + 1;
    } else {
      // A ">" inside a quoted attribute value does not end the tag.
      let end = open + 1;
      let quote: string | null = null;
      for (; end < xml.length; end++) {
        const ch = xml[end];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === ">") break;
      }
      if (end >= xml.length) throw new Error("unclosed tag");
      const body = xml.slice(open + 1, end);
      at = end + 1;
      if (body.startsWith("/")) {
        const name = body.slice(1).trim();
        const element = stack.pop();
        if (!element || element.name !== name) throw new Error(`unexpected </${name}>`);
        close(element);
        continue;
      }
      const selfClosing = body.endsWith("/");
      const inner = selfClosing ? body.slice(0, -1) : body;
      const name = /^[^\s/]+/.exec(inner)?.[0];
      if (!name) throw new Error("tag without a name");
      if (localName(name) === "testsuite" || localName(name) === "testsuites") sawSuite = true;
      const element: Element = { name, attributes: parseAttributes(inner.slice(name.length)), failed: false, skipped: false };
      if (selfClosing) close(element);
      else stack.push(element);
    }
  }
  if (stack.length > 0) throw new Error(`<${stack.at(-1)?.name}> is not closed`);
  if (!sawSuite) throw new Error("no <testsuite> or <testsuites> element");
  return { failing: [...failing].sort(), total, passed };
}
