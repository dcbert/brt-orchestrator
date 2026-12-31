import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TYPED_TASK, type ServerFrame } from "@brt/protocol";
import { ChangeReads, type ChangeReadPort } from "./change-reads.ts";

const FILE = Buffer.from("a patch");
const kept = { bytes: FILE.length, sha256: createHash("sha256").update(FILE).digest("hex") };

describe("downloads of kept changes", () => {
  it("end as offline, and hold no place, when the question cannot be sent", async () => {
    const port = {
      store: { getRun: (id: string) => ({ id, task: { title: "t", text: "" }, state: "delivered", machine_id: "m1" }), getMachine: () => ({ enabled: true }) },
      timeoutMs: 60_000,
      closed: () => false,
      live: () => ({
        conn: {
          send: () => {
            throw new Error("socket broke");
          },
        },
        capabilities: [TYPED_TASK],
      }),
      facts: () => ({ delivery: { ok: true, kept } }),
    } as unknown as ChangeReadPort;
    const reads = new ChangeReads(port);
    for (const id of ["r1", "r2", "r3"]) await expect(reads.read(id)).rejects.toThrow(/offline/);
  });

  it("leave room for other machines while some do not answer", async () => {
    const sent: { machine: string; id: string }[] = [];
    const conns = new Map<string, { send(frame: ServerFrame): boolean }>();
    const conn = (machine: string) => {
      const own = conns.get(machine) ?? { send: (frame: ServerFrame) => (frame.type === "change.read" && sent.push({ machine, id: frame.request_id }), true) };
      conns.set(machine, own);
      return own;
    };
    // The run id names its machine: "m1-r1" is on m1.
    const port = {
      store: { getRun: (id: string) => ({ id, task: { title: "t", text: "" }, state: "delivered", machine_id: id.split("-")[0] }), getMachine: () => ({ enabled: true }) },
      timeoutMs: 60_000,
      closed: () => false,
      live: (machine: string) => ({ conn: conn(machine), capabilities: [TYPED_TASK] }),
      facts: () => ({ delivery: { ok: true, kept } }),
    } as unknown as ChangeReadPort;
    const reads = new ChangeReads(port);
    const silent = ["m1-r1", "m1-r2", "m2-r1", "m2-r2"].map((id) => reads.read(id).catch(() => "ended"));
    await expect(reads.read("m1-r3")).rejects.toThrow();
    const third = reads.read("m3-r1");
    const asked = sent.at(-1);
    expect(asked?.machine).toBe("m3");
    reads.answer(conn("m3"), "m3", { type: "change.content", request_id: asked?.id ?? "", data: FILE.toString("base64") });
    expect((await third).bytes).toEqual(FILE);
    reads.close();
    await Promise.all(silent);
  });
});
