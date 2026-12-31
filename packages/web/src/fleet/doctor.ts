import type { Machine, RepoDoctor } from "@brt/protocol";
import { repoGates, runnerCommand } from "./preflight.ts";

// unknown: the runner does not report it, or the repo has no gates to check; both are said elsewhere or not at all.
export type RepoDoctorState = { state: "unknown" | "off" | "never" } | RepoDoctor;

export function repoDoctor(machine: Machine, repo: string): RepoDoctorState {
  if (machine.doctor === undefined) return { state: "unknown" };
  const found = machine.doctor.repos.find((result) => result.repo === repo);
  if (found !== undefined) return found;
  if (repoGates(machine, repo).state !== "ok") return { state: "unknown" };
  return { state: machine.doctor.enabled ? "never" : "off" };
}

// What a result says besides its state: the failing gates, then the reason.
export const doctorDetail = (result: RepoDoctor): string => [result.failing_gates?.join(", "), result.reason].filter(Boolean).join("; ");

export const doctorCommand = (repo?: string, compose = false): string | null => runnerCommand("doctor", repo, compose);
