import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { EnrolMachineRequest, UpdateMachineRequest } from "@brt/protocol";
import type { AccessWho } from "./access-log.ts";
import type { MachineRecord, Store } from "../store/store.ts";

export const newToken = (): string => `brt_${randomBytes(32).toString("base64url")}`;

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export class MachineExistsError extends Error {}

export class UnknownMachineError extends Error {}

const stored = (store: Store, id: string): MachineRecord => {
  const record = store.getMachine(id);
  if (record === undefined) throw new UnknownMachineError(`unknown machine ${id}`);
  return record;
};

// For a route and for a command on the server. Each runs in a write transaction of the caller, with the check of the
// login and the lines of the access log in it.
export function enrolMachine(store: Store, request: EnrolMachineRequest, who: AccessWho): { record: MachineRecord; token: string } {
  who.check();
  if (store.getMachine(request.id) !== undefined) throw new MachineExistsError(`machine ${request.id} already exists`);
  const token = newToken();
  const record: MachineRecord = {
    id: request.id,
    labels: [...new Set(request.labels)],
    enabled: true,
    draining: false,
    token_hash: hashToken(token),
    slot_limit: null,
    created_at: new Date().toISOString(),
  };
  store.insertMachine(record);
  store.setMachineTokenBy(record.id, who.actor);
  store.logAccess(who.actor, "machine.enrol", `machine ${record.id}`);
  return { record, token };
}

export function newMachineToken(store: Store, id: string, who: AccessWho): { record: MachineRecord; token: string } {
  who.check();
  const token = newToken();
  const record = { ...stored(store, id), token_hash: hashToken(token) };
  store.updateMachine(record);
  store.setMachineTokenBy(id, who.actor);
  store.logAccess(who.actor, "machine.token", `machine ${id}`);
  return { record, token };
}

export function changeMachine(store: Store, id: string, request: UpdateMachineRequest, who: AccessWho): MachineRecord {
  who.check();
  const before = stored(store, id);
  const next = { ...before };
  if (request.enabled !== undefined) next.enabled = request.enabled;
  if (request.draining !== undefined) next.draining = request.draining;
  if (request.labels !== undefined) next.labels = [...new Set(request.labels)];
  if (request.slot_limit !== undefined) next.slot_limit = request.slot_limit;
  store.updateMachine(next);
  if (next.enabled !== before.enabled) store.logAccess(who.actor, next.enabled ? "machine.enable" : "machine.disable", `machine ${id}`);
  const changed = (["labels", "slot_limit", "draining"] as const).filter((field) => JSON.stringify(next[field]) !== JSON.stringify(before[field]));
  if (changed.length > 0) store.logAccess(who.actor, "machine.change", `machine ${id}`, changed);
  return next;
}

export type HubAuth = { kind: "machine"; machineId: string; tokenHash: string } | { kind: "shared" };

// Compares against every stored hash without stopping early, so the time taken does not depend on which one matches.
export function authenticate(records: readonly MachineRecord[], token: string, sharedToken: string | undefined): HubAuth | null {
  const presented = Buffer.from(hashToken(token), "hex");
  let found: MachineRecord | null = null;
  for (const record of records) {
    if (record.token_hash === null) continue;
    if (timingSafeEqual(Buffer.from(record.token_hash, "hex"), presented) && found === null) found = record;
  }
  if (found !== null && found.token_hash !== null) return { kind: "machine", machineId: found.id, tokenHash: found.token_hash };
  if (sharedToken !== undefined && timingSafeEqual(Buffer.from(hashToken(sharedToken), "hex"), presented)) return { kind: "shared" };
  return null;
}

export function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer (.+)$/.exec(header ?? "");
  return match?.[1] ?? null;
}
