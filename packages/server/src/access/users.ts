import { randomBytes } from "node:crypto";
import { AutoDeliveryPersonName } from "@brt/protocol";
import { z } from "zod";
import { hashToken } from "./machines.ts";
import type { Store } from "../store/store.ts";

export type User = { id: string; name: string; token_at: string; created_at: string; disabled_at: string | null };

export class UserRefusedError extends Error {}

// Names that a log or a list gives to somebody who is not a user.
const RESERVED_IDS = ["shared", "unknown", "orchestrator", "no-login", "auto", "server"];

const UserId = z
  .string()
  .max(40, "a user id has at most 40 characters")
  .regex(/^[a-z0-9][a-z0-9-]*$/, "a user id has only a-z, 0-9 and -, and does not start with -")
  .refine((id) => !RESERVED_IDS.includes(id), "this id is reserved");

// Characters that show nothing but are letters for Unicode, such as U+3164.
const NOT_SHOWN = /\p{Default_Ignorable_Code_Point}/gu;
// Upper case first: it makes ß and ss, and both small sigmas, the same.
export const nameKey = (name: string): string => name.normalize("NFKC").toUpperCase().toLowerCase().replace(NOT_SHOWN, "").trim();

const UserName = AutoDeliveryPersonName.refine((name) => nameKey(name) !== "", "the name shows nothing");

const newUserToken = (): string => `brt_user_${randomBytes(32).toString("base64url")}`;

function valid<T>(schema: z.ZodType<T>, value: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new UserRefusedError(parsed.error.issues.map((issue) => issue.message).join("; "));
  return parsed.data;
}

// Each returns the token, which the caller shows once.
export function addUser(store: Store, id: string, name: string): { user: User; token: string } {
  const token = newUserToken();
  return { user: store.insertUser(valid(UserId, id), valid(UserName, name), hashToken(token)), token };
}

export function newTokenOfUser(store: Store, id: string): { user: User; token: string } {
  const token = newUserToken();
  return { user: store.replaceUserToken(id, hashToken(token)), token };
}

// For a value in a line of a terminal: nothing in it can end the line, move the cursor, turn the text direction or
// hide. A backslash is doubled, so an escape cannot be imitated.
export const printable = (value: string): string =>
  value.replace(/\\/g, "\\\\").replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu, (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`);
