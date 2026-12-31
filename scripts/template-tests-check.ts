// Runs inside the container of scripts/template-tests.sh. Vitest exits 0 when a test is skipped, so the result of
// each expected test is read from its report.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMPLATES = ["python-pytest", "java-maven", "java-gradle"];
const SUITE = "the doctor on a sample repo per template";

const reportFile = join(tmpdir(), "template-tests.json");
const run = spawnSync(
  "npx",
  ["vitest", "run", "packages/runner/src/setup/gate-templates.test.ts", "-t", `(${TEMPLATES.join("|")}): setup and every gate pass`, "--reporter=verbose", "--reporter=json", `--outputFile.json=${reportFile}`],
  { stdio: "inherit" },
);
if (!existsSync(reportFile)) {
  console.error("vitest wrote no report");
  process.exit(1);
}
const report = JSON.parse(readFileSync(reportFile, "utf8")) as { testResults: { assertionResults: { ancestorTitles: string[]; title: string; status: string }[] }[] };
const tests = report.testResults.flatMap((file) => file.assertionResults);
let bad = run.status === 0 ? 0 : 1;
for (const template of TEMPLATES) {
  // The end of the name says that the gates ran in the gate sandbox.
  const title = `${template}: setup and every gate pass in the gate sandbox without the gate network`;
  const status = tests.find((test) => test.ancestorTitles.includes(SUITE) && test.title === title)?.status ?? "did not run";
  console.log(`${template}: ${status}`);
  if (status !== "passed") bad = 1;
}
process.exit(bad);
