import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { inCompose } from "@brt/protocol";

export const TOOLS_GUIDE = "https://github.com/dcbert/brt-orchestrator/blob/main/docs/guides/runner-image.md#language-stacks";

interface Stack {
  title: string;
  // Files at the root of a checkout. One that starts with "*" is the end of a name.
  markers: string[];
  needs: string[];
  // Its name in BRT_WORKER_TOOLS. Absent: deploy/worker-tools.sh does not know it. Python is in the image without it.
  name?: string;
}

const STACKS: readonly Stack[] = [
  { title: "Node.js", markers: ["package.json"], needs: ["node", "npm"] },
  { title: "Python", markers: ["pyproject.toml", "setup.py", "requirements.txt"], needs: ["python3"], name: "python" },
  { title: "Go", markers: ["go.mod"], needs: ["go"], name: "go" },
  { title: "Rust", markers: ["Cargo.toml"], needs: ["cargo"], name: "rust" },
  { title: "Java with Maven", markers: ["pom.xml"], needs: ["java", "mvn"], name: "java" },
  { title: "Java with Gradle", markers: ["gradlew", "build.gradle", "build.gradle.kts"], needs: ["java"], name: "java" },
  { title: "PHP", markers: ["composer.json"], needs: ["php", "composer"], name: "php" },
  { title: "Ruby", markers: ["Gemfile"], needs: ["ruby", "bundle"], name: "ruby" },
  { title: "C or C++", markers: ["CMakeLists.txt", "configure.ac", "meson.build"], needs: ["cc"], name: "c" },
  { title: ".NET", markers: ["global.json", "*.sln", "*.slnx", "*.csproj"], needs: ["dotnet"] },
];

// Other programs of these stacks that a gate can name.
const PROGRAMS: Readonly<Record<string, string>> = {
  python: "python", pip: "python", pip3: "python", gofmt: "go", rustc: "rust", rustfmt: "rust", javac: "java", gem: "ruby", rake: "ruby", gcc: "c", "g++": "c", "c++": "c", make: "c", cmake: "c", ninja: "c",
};

export function onPath(tool: string, path: string = process.env.PATH ?? ""): boolean {
  return path.split(delimiter).some((dir) => {
    const file = join(dir === "" ? "." : dir, tool);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

const stackOf = (tool: string): string | undefined => STACKS.find((stack) => stack.needs.includes(tool))?.name ?? (Object.hasOwn(PROGRAMS, tool) ? PROGRAMS[tool] : undefined);
export const isKnownTool = (tool: string): boolean => STACKS.some((stack) => stack.needs.includes(tool)) || Object.hasOwn(PROGRAMS, tool);

function hasMarker(checkout: string, marker: string): boolean {
  if (!marker.startsWith("*")) return existsSync(join(checkout, marker));
  try {
    return readdirSync(checkout).some((name) => name.endsWith(marker.slice(1)));
  } catch {
    return false;
  }
}

export interface MissingTools {
  // Such as "Python".
  title: string;
  tools: string[];
}

export interface Language {
  title: string;
  // The file that says so.
  file: string;
}

export const languagesOf = (checkout: string): Language[] =>
  STACKS.flatMap(({ title, markers }) => {
    const file = markers.find((marker) => hasMarker(checkout, marker));
    return file === undefined ? [] : [{ title, file }];
  });

// The languages whose files are at the root of the checkout and whose programs this worker does not have.
export const missingTools = (checkout: string, path?: string): MissingTools[] =>
  STACKS.filter((stack) => stack.markers.some((marker) => hasMarker(checkout, marker))).flatMap(({ title, needs }) => {
    const tools = needs.filter((tool) => !onPath(tool, path));
    return tools.length === 0 ? [] : [{ title, tools }];
  });

// How these programs get onto this worker.
export function toolsHelp(tools: readonly string[], env: NodeJS.ProcessEnv = process.env): string {
  const names = tools.map(stackOf);
  if (!inCompose(env) || names.includes(undefined)) return `Install ${tools.join(" and ")} on the worker, on the PATH of the runner. For a worker in a container: ${TOOLS_GUIDE}`;
  const python = names.includes("python") ? " The worker image of BRT has Python, so this worker runs an older image or one of your own." : "";
  const build = "docker compose up -d --build";
  if (names.every((name) => name === "python")) return `In the folder of BRT on the host: ${build}.${python} More: ${TOOLS_GUIDE}`;
  // One Java at a time; the one that is there has java and mvn.
  const wanted = [...new Set([...(env.BRT_WORKER_TOOLS ?? "").split(/[\s,]+/), ...(names as string[])])].filter((name) => name !== "" && name !== "python");
  return `In the folder of BRT on the host: printf '\\n%s\\n' 'BRT_WORKER_TOOLS="${wanted.join(" ")}"' >> .env && ${build}.${python} More: ${TOOLS_GUIDE}`;
}

// The program that a shell did not find, from the end of its output.
export function notFoundTool(output: string): string | null {
  const found = [...output.matchAll(/^(?:.*: )?([\w.+-]+): (?:command )?not found$/gm)].at(-1);
  return found?.[1] ?? null;
}
