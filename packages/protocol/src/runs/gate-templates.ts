import type { z } from "zod";
import type { GatesFile, RepoGates } from "./pipeline.ts";
import go from "./gate-templates/go.json" with { type: "json" };
import javaGradle from "./gate-templates/java-gradle.json" with { type: "json" };
import javaMaven from "./gate-templates/java-maven.json" with { type: "json" };
import nodeNpm from "./gate-templates/node-npm.json" with { type: "json" };
import pythonPytest from "./gate-templates/python-pytest.json" with { type: "json" };
import rust from "./gate-templates/rust.json" with { type: "json" };

// An entry of gates.json as a file has it: without the defaults that reading it fills in.
export type RepoGatesInput = z.input<typeof RepoGates>;

export interface GateTemplate {
  name: string;
  title: string;
  // Files at the root of a checkout that suggest the template.
  markers: string[];
  entry: RepoGatesInput;
}

export const GATE_TEMPLATES: readonly GateTemplate[] = [
  { name: "node-npm", title: "Node.js with npm and a lockfile", markers: ["package-lock.json"], entry: nodeNpm },
  { name: "python-pytest", title: "Python with pytest", markers: ["pyproject.toml", "setup.py"], entry: pythonPytest as RepoGatesInput },
  { name: "go", title: "Go modules", markers: ["go.mod"], entry: go },
  { name: "rust", title: "Rust with Cargo", markers: ["Cargo.toml"], entry: rust },
  { name: "java-maven", title: "Java with Maven", markers: ["pom.xml"], entry: javaMaven },
  { name: "java-gradle", title: "Java with the Gradle wrapper", markers: ["gradlew"], entry: javaGradle },
];

// JSON.parse keeps such a key, but the schema read drops it: a run would never see the entry.
export const gatesAliasProblem = (repo: string): string | null => (repo === "__proto__" ? `a repo alias "__proto__" cannot have an entry in` : null);

export const gatesFileText = (file: z.input<typeof GatesFile>): string => `${JSON.stringify(file, null, 2)}\n`;
