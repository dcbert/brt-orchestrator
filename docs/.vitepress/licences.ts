import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin } from "vitepress";

/** The folder of the npm package that a bundled module belongs to. */
const packageOf = (id: string) => /^\0?(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(id)?.[1];

const mit = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

/** Packages that npm delivers without their licence text. The copyright is the one in their own files. */
const withoutText: Record<string, string> = {
  "@docsearch/css": `MIT License\n\n© Algolia, Inc. and contributors\n\n${mit}`,
};

/** Writes the licence texts of all packages in the website to `licenses/third-party.txt`. A package without one stops the build. */
export function licences(): Plugin {
  return {
    name: "licences",
    apply: "build",
    generateBundle(_options, bundle) {
      const folders = new Set<string>();
      for (const file of Object.values(bundle)) {
        if (file.type !== "chunk") continue;
        for (const id of Object.keys(file.modules)) {
          const folder = packageOf(id);
          if (folder !== undefined) folders.add(folder);
        }
      }
      const texts = new Map<string, string>();
      for (const folder of folders) {
        const { name = "", version, license } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as Record<string, string>;
        const files = readdirSync(folder).filter((f) => /^(licen[cs]e|copying|notice|third[_-]party)/i.test(f)).sort();
        const own = withoutText[name];
        if (own === undefined && !files.some((f) => /^(licen[cs]e|copying)/i.test(f))) this.error(`${name} ${version} is in the website and has no licence text in ${folder}`);
        texts.set(`${name} ${version}`, [`${name} ${version} (${license})`, ...(own === undefined ? [] : [own]), ...files.map((f) => readFileSync(join(folder, f), "utf8").trim())].join("\n\n"));
      }
      const parts = [...texts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, text]) => text);
      // The byte order mark: many servers do not say that a text file is UTF-8.
      this.emitFile({ type: "asset", fileName: "licenses/third-party.txt", source: `\uFEFF${parts.join(`\n\n${"-".repeat(80)}\n\n`)}\n` });
    },
  };
}
