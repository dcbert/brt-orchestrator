import { segmentMatches, type DiffFile, type Plan } from "@brt/protocol";

// The one thing BRT checks itself about a plan: the file names of the plan against the file names of the change.
// Where a path of the plan is in doubt, it counts as not matched: one difference too many is read, a hidden one is not.

export type Comparison = {
  // Paths of the plan under which no file changed.
  unchanged: string[];
  // Changed files that no path of the plan covers.
  unplanned: string[];
  // Folders and patterns of the plan, with how many changed files each covers: such a match says little.
  wide: { path: string; files: number }[];
  // Entries of the plan that BRT does not read as a file name.
  unread: string[];
  // How many entries were compared.
  named: number;
};

// More names than this in the braces of one entry are not read.
const MAX_NAMES = 32;

function normal(path: string): string {
  return path
    .trim()
    .replace(/^[`'"]+|[`'"]+$/g, "")
    .replace(/:\d+(?:-\d+)?$/, "")
    .replace(/^(?:\.?\/)+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
}

// `{a,b}` stands for both names. undefined: more names than are read.
function braces(path: string): string[] | undefined {
  const found = /\{([^{}]*,[^{}]*)\}/.exec(path);
  if (found === null) return [path];
  const all: string[] = [];
  for (const one of (found[1] ?? "").split(",")) {
    const rest = braces(path.slice(0, found.index) + one + path.slice(found.index + found[0].length));
    if (rest === undefined || all.length + rest.length > MAX_NAMES) return undefined;
    all.push(...rest);
  }
  return all;
}

const isPattern = (path: string): boolean => /[*?]/.test(path);

// `*` and `?` stay in one folder, a folder named `**` is any number of folders. Square brackets are part of a name, as
// in routes. No regular expression: a plan with many stars must not stop the page.
function globTest(glob: string): (name: string) => boolean {
  const segments = glob.split("/").map((segment) => [...segment]);
  return (name) => {
    const parts = name.split("/").map((part) => [...part]);
    let reached = new Set([0]);
    for (const segment of segments) {
      const next = new Set<number>();
      if (segment.join("") === "**") for (let i = Math.min(...reached); i <= parts.length; i++) next.add(i);
      else for (const i of reached) if (i < parts.length && segmentMatches(segment, parts[i] ?? [])) next.add(i + 1);
      if (next.size === 0) return false;
      reached = next;
    }
    return reached.has(parts.length);
  };
}

// Words and placeholders are no file name. A text with a space is one only when it ends as a file does.
const noFileName = (path: string): boolean => path === "" || path === "." || /[<>{}…]|\.\.\./.test(path) || (/\s/.test(path) && !/\.[A-Za-z0-9]{1,8}$/.test(path));

export function comparePlan(plan: Plan, files: readonly Pick<DiffFile, "path" | "old_path">[]): Comparison {
  const unchanged: string[] = [];
  const wide: Comparison["wide"] = [];
  const unread: string[] = [];
  // A renamed file has two names, and the plan must name both: one of them hides where the file came from or went to.
  const names = files.map((f) => (f.old_path === undefined ? [f.path] : [f.path, f.old_path]));
  const covered = names.map((both) => both.map(() => false));
  // A path written twice in two ways is one, shown as it came first.
  const given = new Map<string, string>();
  for (const entry of plan.changes.flatMap((c) => c.paths)) if (!given.has(normal(entry))) given.set(normal(entry), entry);
  let named = 0;

  const cover = (test: (name: string) => boolean): number => {
    let found = 0;
    names.forEach((both, i) => {
      const hits = both.map(test);
      if (!hits.includes(true)) return;
      found++;
      hits.forEach((hit, side) => hit && ((covered[i] as boolean[])[side] = true));
    });
    return found;
  };

  const compare = (entry: string, patterns: readonly string[]): void => {
    let found = 0;
    let isWide = false;
    for (const path of patterns) {
      let here = cover((name) => name === path || name === entry);
      if (here === 0) {
        here = cover(isPattern(path) ? globTest(path) : (name) => path !== "" && name.startsWith(`${path}/`));
        isWide ||= here > 0;
      }
      found += here;
    }
    named++;
    if (found === 0) unchanged.push(entry);
    if (isWide) wide.push({ path: entry, files: found });
  };

  for (const [path, entry] of given) {
    const all = braces(path);
    // Only wildcards would cover every file.
    if (all === undefined || all.some((one) => isPattern(one) && !/[^*?,./]/.test(one))) {
      unread.push(entry);
      continue;
    }
    const clean = all.map(normal);
    if (clean.some(isPattern)) compare(entry, clean);
    else {
      for (const one of clean) {
        const shown = clean.length === 1 ? entry : one;
        const exists = names.some((both) => both.some((name) => name === one || name.startsWith(`${one}/`)));
        if (!exists && noFileName(one)) unread.push(shown);
        else compare(shown, [one]);
      }
    }
  }

  const unplanned = files.flatMap((file, i): string[] => {
    const [current, old] = covered[i] as boolean[];
    if (file.old_path === undefined) return current ? [] : [file.path];
    if (current && old) return [];
    return [current ? `${file.old_path} (renamed to ${file.path})` : `${file.path} (renamed from ${file.old_path})`];
  });
  return { unchanged, unplanned, wide, unread, named };
}
