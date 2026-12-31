// The start page of the website shows recorded runs and draws the marks and colours of the app. These tests keep
// both true: the facts against the recording, the look against the code of the app.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./sources.ts";
import { marks } from "../../../docs/.vitepress/theme/landing/marks.ts";
import { cent, payments } from "../../../docs/.vitepress/theme/landing/run.ts";

const read = (path: string): string => readFileSync(join(repoRoot, path), "utf8");

interface Round {
  results: { output_tail: string }[];
}
interface Recording {
  run: { state: string; attention_reason?: string; usage: { cost_usd_estimate: number } };
  stages: { stage: string; wall_ms: number }[];
  evidence: {
    ticket: { title: string; body: string };
    baseline: Round;
    latest: Round;
    diff: { files: { path: string; added: number; removed: number }[]; added: number; removed: number; patch: string };
    report: { headline: string; open_decisions_short: string[] };
    review: { findings: { detail: string; severity: string }[] };
  };
}

const recorded = (file: string): Recording => JSON.parse(read(`scripts/brand/${file}`)) as Recording;
const passed = (round: Round): string[] => [...(round.results[0]?.output_tail ?? "").matchAll(/^✔ (.+) \([\d.]+ms\)$/gm)].map((m) => m[1] as string);

// Each run of the start page that ended as planned, with its recording, and what stands in the line where the agent decides.
const runs = [{ name: "the half cent", run: cent, recording: "recorded-run.json", decides: "Math.round" }];

describe.each(runs)("$name on the start page", ({ run, recording, decides }) => {
  const { run: end, stages, evidence } = recorded(recording);
  const { ticket, seconds, tests, file, patch, decided, reviewSaid, choices, change } = run;

  it("has the ticket and nothing between its two parts", () => {
    expect(ticket.title).toBe(evidence.ticket.title);
    expect(`${ticket.before} ${ticket.after}`).toBe(evidence.ticket.body);
  });

  it("has the times of the recording", () => {
    const time = (...names: string[]): string => {
      const s = stages.filter((stage) => names.includes(stage.stage)).reduce((sum, stage) => sum + stage.wall_ms, 0) / 1000;
      return s < 10 ? s.toFixed(1) : s.toFixed(0);
    };
    expect(seconds).toEqual({ prepare: time("prepare", "baseline"), build: time("implement"), check: time("gates"), review: time("review") });
  });

  it("has the tests of both rounds", () => {
    const before = new Set(passed(evidence.baseline));
    expect(tests.map(({ name, before, after }) => ({ name, before, after }))).toEqual(
      passed(evidence.latest).map((name) => ({ name, before: before.has(name) ? "passed" : "new", after: "passed" })),
    );
  });

  it("has a part of the change of the file, with the line where the agent decides", () => {
    const { files, added, removed } = evidence.diff;
    expect(files.map((f) => f.path)).toContain(file);
    expect(change).toEqual({ files: files.length, lines: added + removed });
    expect(evidence.diff.patch).toContain(patch.join("\n"));
    expect(patch[decided]).toContain(decides);
    expect(tests.filter((t) => t.decided)).toHaveLength(1);
  });

  it("quotes the agent and the review word for word", () => {
    expect(choices).toEqual(evidence.report.open_decisions_short);
    expect(evidence.review.findings.map((f) => f.detail).join("\n")).toContain(`${reviewSaid.before} ${reviewSaid.marked} ${reviewSaid.after}`);
    expect(end.state).toBe("to_evaluate");
    expect(evidence.review.findings.map((f) => f.severity)).not.toContain("blocker");
  });
});

describe("the run that BRT stopped, on the start page", () => {
  const { run: end, evidence } = recorded("stopped-run.json");
  const { title, tests, agentSaid, reviewSaid, cents } = payments;

  it("waited for a person because the review still had a blocker after the one repair", () => {
    expect(end.state).toBe("needs_attention");
    expect(end.attention_reason).toBe("the reviewer still found 1 blocker(s) after 1 round(s) of fixes");
  });

  it("has the ticket, and only green tests", () => {
    expect(title).toBe(evidence.ticket.title);
    expect(passed(evidence.latest)).toHaveLength(tests);
    expect(evidence.latest.results[0]?.output_tail).toContain(`\nℹ tests ${tests}\nℹ suites 0\nℹ pass ${tests}\nℹ fail 0\n`);
  });

  it("quotes the agent, and the blocker of the review, word for word", () => {
    expect(evidence.report.headline).toContain(agentSaid);
    const blockers = evidence.review.findings.filter((f) => f.severity === "blocker");
    expect(blockers).toHaveLength(1);
    expect(blockers[0]?.detail).toContain(reviewSaid);
  });

  // The recording ends at the stop, so the cost with the two requests stands only on the page of the example.
  it("has its cost, and the cost of the first run, at the end of the start page", () => {
    const start = read("docs/index.md");
    expect(start).toContain(`The discount run cost about $${recorded("recorded-run.json").run.usage.cost_usd_estimate.toFixed(2)} and the payment run $3.51,`);
    expect(read("docs/examples/retry-failed-payments.md")).toContain(`| Cost so far, an estimate | $1.34 | $${end.usage.cost_usd_estimate.toFixed(2)} | $2.62 | $3.51 |`);
  });

  // The check itself runs only by hand, see docs/examples/retry-failed-payments.md.
  it("is the change of the example, and the amount is the one of its check", () => {
    expect(read("examples/shop-orders-check/changes/2-stopped-by-the-review.patch")).toBe(evidence.diff.patch);
    const amounts = [...read("examples/shop-orders-check/extra/replaced-order.js").matchAll(/amountCents: (\d+)/g)].map((m) => Number(m[1]));
    expect(amounts).toEqual([cents, cents]);
  });
});

describe("the look of the start page", () => {
  const css = read("docs/.vitepress/theme/landing/landing.css");
  const app = read("packages/web/src/styles.css");

  it("draws the marks of the app", () => {
    const source = read("packages/web/src/components/app/mark.tsx").replaceAll("strokeWidth", "stroke-width").replace(/\s*\/>/g, "/>").replace(/>\s+</g, "><");
    for (const [kind, svg] of Object.entries(marks)) expect(source, kind).toContain(svg);
  });

  it("has the colours of the app in both themes", () => {
    const colours = (text: string, prefix: string): Map<string, string> => new Map([...text.matchAll(new RegExp(`^ +--${prefix}([a-z-]+): (#[0-9a-f]{6});`, "gm"))].map((m) => [m[1] as string, m[2] as string]));
    const own: Record<string, string> = { first: "logo-first", second: "logo-second" };
    const night = css.indexOf(".dark &");
    const themes = [
      [css.slice(0, night), app.slice(0, app.indexOf("\n.dark {"))],
      [css.slice(night, css.indexOf("\n  }\n", night)), app.slice(app.indexOf("\n.dark {"))],
    ] as const;
    for (const [mine, theirs] of themes) {
      const expected = colours(theirs, "color-");
      const found = colours(mine, "");
      expect(found.size).toBeGreaterThan(12);
      for (const [name, value] of found) expect(value, name).toBe(expected.get(own[name] ?? name));
    }
  });
});

describe("the text of the start page", () => {
  it("has the commands of the README", () => {
    const commands = (path: string): string | undefined => /```sh\n(git clone[\s\S]+?)```/.exec(read(path))?.[1];
    expect(commands("docs/index.md")).toBeDefined();
    expect(commands("docs/index.md")).toBe(commands("README.md"));
  });
});
