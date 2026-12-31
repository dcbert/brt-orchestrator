import js from "@eslint/js";
import tseslint from "typescript-eslint";

const TESTS = ["**/*.test.ts", "**/*.test.tsx", "**/testing/**"];
const ALIAS = { group: ["@/*"], message: "Use a relative import with the extension; the @/ alias is only for the shadcn CLI." };
const OTHER_PACKAGE = { group: ["protocol", "server", "runner", "web", "testkit"].map((name) => `**/${name}/src/**`), message: "Import another package by its name, not by a path." };
// With the files at the top that load the whole package.
const folders = (names, message) => ({ group: [...names.map((name) => `**/${name}/**`), "../index.ts", "../main.ts"], message });
// Of two blocks that set this rule for one file only the last one counts, so each block names all its patterns.
const imports = (files, ...patterns) => ({ files, ignores: TESTS, rules: { "no-restricted-imports": ["error", { patterns }] } });

export default tseslint.config(
  // examples/ holds projects as the agents of the docs found them, with their own tests.
  { ignores: ["**/node_modules/**", "**/dist/**", "**/coverage/**", "docs/.vitepress/cache/**", "packages/runner/src/**/starters/**", "examples/**"] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
    },
  },
  // Runs in the browser as it is, without the bundler.
  { files: ["packages/web/public/**"], languageOptions: { sourceType: "script", globals: { window: "readonly" } } },
  { files: ["packages/web/**"], rules: { "no-restricted-imports": ["error", { patterns: [ALIAS] }] } },
  imports(["packages/{protocol,server,runner,testkit}/src/**"], OTHER_PACKAGE),
  imports(["packages/web/src/**"], ALIAS, OTHER_PACKAGE),
  imports(
    ["packages/server/src/runs/**"],
    OTHER_PACKAGE,
    folders(["access", "delivery", "http", "memory", "orchestrator", "pipeline", "store", "testing"], "runs/ is the lowest folder of the server: it imports no other one."),
  ),
  {
    files: ["packages/server/src/{delivery,memory}/**"],
    ignores: TESTS,
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [{ ...folders(["http", "orchestrator"], "The orchestrator and the routes use this folder, not the other way round. Only its types are allowed."), allowTypeImports: true }] },
      ],
    },
  },
  imports(
    ["packages/web/src/{advice,auto-delivery,board,feed,fleet,graph,line,memory,people,pipeline,presets,projects,replay,status,transcript}/**"],
    ALIAS,
    OTHER_PACKAGE,
    { group: ["**/ui/**", "!**/components/ui/**"], message: "The pages in ui/ use the models, not the other way round." },
  ),
);
