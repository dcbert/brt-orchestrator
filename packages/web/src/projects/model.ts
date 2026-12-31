import { PROJECT_LIMITS, projectIdFrom, type Project, type ProjectColour } from "@brt/protocol";

export type MemberKind = "repos" | "workspaces";

// Written out so the class names reach the stylesheet.
const MARK: Record<ProjectColour, string> = {
  blue: "bg-project-blue",
  teal: "bg-project-teal",
  green: "bg-project-green",
  yellow: "bg-project-yellow",
  orange: "bg-project-orange",
  rose: "bg-project-rose",
  pink: "bg-project-pink",
  violet: "bg-project-violet",
};

// A colour of a newer server gets a neutral mark.
export const markClass = (colour: string): string => MARK[colour as ProjectColour] ?? "bg-idle";

export const colourName = (colour: string): string => colour.charAt(0).toUpperCase() + colour.slice(1);

export function newProjectId(name: string, taken: ReadonlySet<string>): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    const id = projectIdFrom(name, Array.from(bytes, (b) => alphabet[b % alphabet.length]).join(""));
    if (!taken.has(id)) return id;
  }
}

// The projects that hold a member, in list order. The first one is the default for runs started without a choice.
export const holdersOf = (projects: readonly Project[], kind: MemberKind, name: string): Project[] => projects.filter((p) => p[kind].includes(name));

// Members of this project that are in another project too and for which this project comes first.
export function defaultFor(projects: readonly Project[], project: Project): string[] {
  return (["repos", "workspaces"] as const).flatMap((kind) =>
    project[kind].filter((name) => {
      const holders = holdersOf(projects, kind, name);
      return holders.length > 1 && holders[0]?.id === project.id;
    }),
  );
}

const same = (a: Project, b: Project) =>
  a.name === b.name && a.colour === b.colour && a.repos.join("\n") === b.repos.join("\n") && a.workspaces.join("\n") === b.workspaces.join("\n") && a.slot_limit === b.slot_limit && a.default_preset === b.default_preset;

// What changed in the projects, in words for the save bar.
export function projectChanges(base: readonly Project[], now: readonly Project[]): string[] {
  const out: string[] = [];
  const before = new Map(base.map((p) => [p.id, p]));
  const after = new Map(now.map((p) => [p.id, p]));
  for (const p of now) {
    const old = before.get(p.id);
    if (old === undefined) out.push(`project “${p.name}” added`);
    else if (!same(old, p)) out.push(`project “${p.name}”`);
  }
  for (const p of base) if (!after.has(p.id)) out.push(`project “${p.name}” deleted`);
  const kept = (list: readonly Project[], other: Map<string, Project>) => list.filter((p) => other.has(p.id)).map((p) => p.id).join("\n");
  if (kept(base, after) !== kept(now, before)) out.push("order of projects");
  return out;
}

// The slot limit field of the project editor: empty is no limit. The server takes the bounds of a repo limit.
export function slotLimitError(text: string): string | null {
  const t = text.trim();
  if (t === "") return null;
  return /^\d+$/.test(t) && Number(t) >= 1 && Number(t) <= PROJECT_LIMITS.slotLimit ? null : `Write a whole number from 1 to ${PROJECT_LIMITS.slotLimit}, or leave it empty for no limit.`;
}

export type LimitState = "under" | "at" | "over";

// Where the runs of a project that hold a slot (projectLoads) stand against its slot limit.
export const limitState = (working: number, limit: number): LimitState => (working > limit ? "over" : working === limit ? "at" : "under");

export function move<T>(list: readonly T[], index: number, by: -1 | 1): T[] {
  const to = index + by;
  if (to < 0 || to >= list.length) return [...list];
  const out = [...list];
  [out[index], out[to]] = [out[to] as T, out[index] as T];
  return out;
}
