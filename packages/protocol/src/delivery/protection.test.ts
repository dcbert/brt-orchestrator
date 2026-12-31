import { describe, expect, it } from "vitest";
import { decodeRunnerFrame, decodeServerFrame } from "../wire/frames.ts";
import { PROTECTION_FUTURE_MS, PROTECTION_OLD_MS, PROTECTION_REASONS, PROTECTION_REASON_UNKNOWN, type ProtectionClaim, boundClaims, claimFromAnswer, isOldClaim, protectionReasonText, protectionSummary, serverClaim, type ProtectionState } from "./protection.ts";

const AT = "2026-12-20T10:00:00.000Z";
const project = { forge: "github", host: "github.com", path: "acme/solar" };
const m1 = { id: "m1", enrolled_at: "2026-12-01T00:00:00.000Z" };
const m2 = { id: "m2", enrolled_at: "2026-12-02T00:00:00.000Z" };
const binding = { project, machines: [m1, m2] };
const claim = (state: ProtectionState, machine = m1, over: Partial<ProtectionClaim> = {}): ProtectionClaim => ({
  state,
  required_checks: state === "protected" ? ["ci"] : [],
  read_at: AT,
  machine_id: machine.id,
  enrolled_at: machine.enrolled_at,
  project,
  ...over,
});

describe("a claim of the runner", () => {
  it("is protected only with a check; the answer's reason and detail are kept only when it is not protected", () => {
    const asked = { machine: m1, project, at: AT };
    expect(claimFromAnswer({ state: "protected", required_checks: ["ci"], reason: "x", detail: "y" }, asked)).toEqual({ state: "protected", required_checks: ["ci"], read_at: AT, machine_id: "m1", enrolled_at: m1.enrolled_at, project });
    expect(claimFromAnswer({ state: "protected" }, asked)).toMatchObject({ state: "unknown", reason: "answer_invalid", required_checks: [] });
    expect(claimFromAnswer({ state: "protected", required_checks: [] }, asked).state).toBe("unknown");
    expect(claimFromAnswer({ state: "unprotected", required_checks: ["ci"], reason: "login_can_skip" }, asked)).toMatchObject({ state: "unprotected", required_checks: [], reason: "login_can_skip" });
    expect(claimFromAnswer({ state: "unknown", reason: "forge_refused", detail: "Upgrade to GitHub Pro (HTTP 403)" }, asked)).toMatchObject({ state: "unknown", detail: "Upgrade to GitHub Pro (HTTP 403)" });
    expect(serverClaim("too_old", asked)).toMatchObject({ state: "unknown", reason: "too_old", by_server: true, read_at: AT });
  });

  it("counts only from a machine bound now as it was enrolled then, about the bound project", () => {
    const claims = [claim("protected"), claim("protected", { id: "m9", enrolled_at: AT }), claim("protected", { ...m2, enrolled_at: AT }), claim("protected", m2, { project: { ...project, path: "acme/other" } })];
    expect(boundClaims(claims, binding).map((c) => c.machine_id)).toEqual(["m1"]);
    expect(boundClaims(claims, undefined)).toEqual([]);
  });

  const NOW = Date.parse(AT) + 60_000;
  const sum = (protection: ProtectionClaim[], now = NOW) => protectionSummary({ binding, protection }, now);

  it("keeps the three states apart, and the strict one wins when machines differ", () => {
    expect(protectionSummary(undefined, NOW)).toEqual({ state: "unknown", machines: [], claims: [], differ: false });
    expect(sum([claim("protected"), claim("protected", m2)])).toMatchObject({ state: "protected", differ: false });
    expect(sum([claim("protected"), claim("unprotected", m2)])).toMatchObject({ state: "unprotected", differ: true, deciding: { machine_id: "m2" } });
    expect(sum([claim("unprotected"), claim("unknown", m2)])).toMatchObject({ state: "unknown", differ: true });
    expect(sum([claim("unknown"), claim("protected", m2)])).toMatchObject({ state: "unknown" });
    // The age is the age of the oldest claim that counts.
    expect(sum([claim("protected"), claim("protected", m2, { read_at: "2026-12-20T09:00:00.000Z" })]).read_at).toBe("2026-12-20T09:00:00.000Z");
    for (const a of ["protected", "unprotected", "unknown"] as const) {
      for (const b of ["protected", "unprotected", "unknown"] as const) {
        const state = sum([claim(a), claim(b, m2)]).state;
        // Never protected unless both say so; never "not protected" when one is not known.
        expect(state === "protected").toBe(a === "protected" && b === "protected");
        if (a === "unknown" || b === "unknown") expect(state).toBe("unknown");
      }
    }
  });

  it("counts a bound machine that never answered as not known", () => {
    expect(sum([claim("protected")])).toMatchObject({
      state: "unknown",
      differ: true,
      deciding: { machine_id: "m2", reason: "not_asked" },
      machines: [{ machine_id: "m1", state: "protected" }, { machine_id: "m2", state: "unknown", reason: "not_asked" }],
    });
    expect(sum([])).toMatchObject({ state: "unknown", differ: false, machines: [{ reason: "not_asked" }, { reason: "not_asked" }] });
  });

  it("counts a protected claim older than a day as not known (strict default); an old 'not protected' stays a warning", () => {
    const old = { read_at: "2026-12-19T09:00:00.000Z" };
    expect(sum([claim("protected", m1, old), claim("protected", m2)])).toMatchObject({ state: "unknown", deciding: { machine_id: "m1", reason: "old" } });
    expect(sum([claim("unprotected", m1, old), claim("protected", m2)]).state).toBe("unprotected");
    expect(sum([claim("protected"), claim("protected", m2)], Date.parse(AT) + PROTECTION_OLD_MS + 1).state).toBe("unknown");
    // A "protected" dated 30 days after now, and one whose time cannot be read, are old.
    expect(sum([claim("protected", m1, { read_at: "2027-01-19T10:00:00.000Z" }), claim("protected", m2)])).toMatchObject({ state: "unknown", deciding: { machine_id: "m1", reason: "old" } });
    expect(sum([claim("protected", m1, { read_at: "yesterday" }), claim("protected", m2)])).toMatchObject({ state: "unknown", deciding: { machine_id: "m1", reason: "old" } });
  });

  it("is protected only when every bound machine has a fresh protected claim (property)", () => {
    const options = [undefined, "protected", "protected-old", "unprotected", "unknown", "other-project", "enrolled-again"] as const;
    const make = (o: (typeof options)[number], m: typeof m1): ProtectionClaim[] => {
      if (o === undefined) return [];
      if (o === "protected-old") return [claim("protected", m, { read_at: "2026-12-18T00:00:00.000Z" })];
      if (o === "other-project") return [claim("protected", m, { project: { ...project, path: "acme/other" } })];
      if (o === "enrolled-again") return [claim("protected", { ...m, enrolled_at: AT })];
      return [claim(o, m)];
    };
    for (const a of options) {
      for (const b of options) {
        const state = sum([...make(a, m1), ...make(b, m2)]).state;
        expect([a, b, state === "protected"]).toEqual([a, b, a === "protected" && b === "protected"]);
      }
    }
  });

  it("is old after a day (strict default), also when its time cannot be read", () => {
    const now = Date.parse(AT);
    expect(isOldClaim(AT, now)).toBe(false);
    expect(isOldClaim(AT, now + PROTECTION_OLD_MS)).toBe(false);
    expect(isOldClaim(AT, now + PROTECTION_OLD_MS + 1)).toBe(true);
    expect(isOldClaim("not a time", now)).toBe(true);
    expect(isOldClaim("", now)).toBe(true);
    expect(isOldClaim(undefined, now)).toBe(true);
    // A time in the future: fresh up to five minutes ahead, old beyond, so a clock set back cannot keep a claim alive.
    expect(isOldClaim(new Date(now + PROTECTION_FUTURE_MS).toISOString(), now)).toBe(false);
    expect(isOldClaim(new Date(now + PROTECTION_FUTURE_MS + 1).toISOString(), now)).toBe(true);
    expect(isOldClaim(new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString(), now)).toBe(true);
  });

  it("has words for every reason, and one text for a reason it does not know", () => {
    for (const code of Object.keys(PROTECTION_REASONS)) expect(protectionReasonText(code)).toBe(PROTECTION_REASONS[code]);
    expect(protectionReasonText("constructor")).toBe(PROTECTION_REASON_UNKNOWN);
    expect(protectionReasonText(undefined)).toBe(PROTECTION_REASON_UNKNOWN);
  });
});

describe("the frames", () => {
  it("forge.protection names an alias and a forge project the server can compare; nothing else", () => {
    const ask = { type: "forge.protection", request_id: "r1", repo: "solar", project };
    expect(decodeServerFrame(JSON.stringify(ask)).ok).toBe(true);
    for (const bad of [{ ...ask, repo: "../x" }, { ...ask, project: { ...project, host: "localhost" } }, { ...ask, project: { ...project, path: "acme/so ryn" } }, { ...ask, project: { ...project, extra: 1 } }]) {
      expect(decodeServerFrame(JSON.stringify(bad)).ok).toBe(false);
    }
  });

  it("protection.read has one of three states and bounded fields; an older server does not know it", () => {
    const read = { type: "protection.read", request_id: "r1", state: "protected", required_checks: ["ci"] };
    expect(decodeRunnerFrame(JSON.stringify(read)).ok).toBe(true);
    for (const bad of [
      { ...read, state: "yes" },
      { ...read, required_checks: Array.from({ length: 21 }, (_, i) => `c${i}`) },
      { ...read, required_checks: ["x".repeat(201)] },
      { ...read, detail: "x".repeat(301) },
      { ...read, reason: "Not A Code" },
    ]) {
      expect(decodeRunnerFrame(JSON.stringify(bad)).ok).toBe(false);
    }
  });
});
