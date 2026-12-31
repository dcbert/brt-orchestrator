import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";

const server = process.env.BRT_SERVER ?? "http://127.0.0.1:7400";

// The names of the scripts and styles in the built page carry a hash of their content, so a hash of the page names
// the build. The files of public/ keep their names, so their content counts too.
const publicDir = join(import.meta.dirname, "public");
const buildId: Plugin = {
  name: "brt-build-id",
  apply: "build",
  transformIndexHtml: {
    order: "post",
    handler: (html) => {
      const hash = createHash("sha256").update(html);
      for (const name of readdirSync(publicDir, { recursive: true, encoding: "utf8" }).sort()) {
        const file = join(publicDir, name);
        if (statSync(file).isFile()) hash.update(name).update(readFileSync(file));
      }
      return [{ tag: "meta", attrs: { name: "brt-build", content: hash.digest("hex").slice(0, 16) }, injectTo: "head" }];
    },
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), buildId],
  server: {
    port: 5273,
    strictPort: true,
    proxy: {
      "/api": { target: server, ws: true, changeOrigin: false },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    license: { fileName: "licenses/third-party.txt" },
    // Small font files stay files too: a content security policy with default-src 'self' refuses data: fonts.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
  },
});
