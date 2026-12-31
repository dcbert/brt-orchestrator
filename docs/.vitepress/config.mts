import { readFileSync } from "node:fs";
import { dirname, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type HeadConfig, type MarkdownOptions } from "vitepress";
import { licences } from "./licences.ts";
import { menu, notBuilt } from "./menu.ts";

const docs = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = "https://github.com/dcbert/brt-orchestrator";
const base = process.env.DOCS_BASE ?? "/";
// The public address, with a slash at the end. Only the tags for search engines and shared links use it.
const address = process.env.DOCS_ADDRESS ?? "https://dcbert.github.io/brt-orchestrator/";
const product = "BRT Orchestrator";
const sentence = "Self-hosted web app that runs AI agents on your issues and tickets: your tests check each change, and you approve it before the pull request.";
const titles = new Map(menu.flatMap((group) => group.items.map((item) => [`${item.link.slice(1)}.md`, item.text] as const)));
// Taken from the files of the repo, so there is no second copy of the logo.
const image = (file: string) => `data:image/svg+xml,${encodeURIComponent(readFileSync(resolve(docs, file), "utf8"))}`;
const logo = { light: image("assets/logo.svg"), dark: image("assets/logo-dark.svg"), alt: "BRT Orchestrator" };

// The heading ids of GitHub, so an anchor in the Markdown works in both places. The same rule as in docs.test.ts.
const slugify = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");

const config: MarkdownOptions["config"] = (md) => {
  // A link to a file that is not on the site (source code) goes to GitHub. A link whose text is only the file
  // name of a page gets the name of the page in the menu.
  md.core.ruler.push("links-to-the-repo", (state) => {
    const page = (state.env.realPath ?? state.env.path) as string;
    const tokens = state.tokens.flatMap((t) => t.children ?? []);
    for (const [i, token] of tokens.entries()) {
      const href = token.type === "link_open" ? (token.attrGet("href") ?? "") : "";
      if (href === "" || /^([a-z]+:|\/|#)/i.test(href)) continue;
      const [path = "", anchor] = href.split("#");
      const file = relative(docs, resolve(dirname(page), decodeURI(path)));
      if (!file.startsWith("..") && !notBuilt.some((p) => p.test(file))) {
        const label = tokens[i + 1];
        const title = titles.get(file);
        if (title !== undefined && label?.type === "text" && label.content === posix.basename(file)) label.content = title;
        continue;
      }
      token.attrSet("href", `${repo}/blob/main/${posix.join("docs", file)}${anchor === undefined ? "" : `#${anchor}`}`);
    }
  });

  // Each part of the start page starts with a heading and stands on its own ground, so it needs an element of its own.
  md.core.ruler.push("parts-of-the-start-page", (state) => {
    if (state.env.relativePath !== "index.md") return;
    const html = (content: string) => Object.assign(new state.Token("html_block", "", 0), { content });
    const parts = state.tokens.flatMap((t, i) => (t.type === "heading_open" && t.tag === "h2" ? [html(i === 0 ? "<section>\n" : "</section>\n<section>\n"), t] : [t]));
    state.tokens = [...parts, html("</section>\n")];
  });

  // Outside code, Vue would read {{ }} in a page as an expression.
  const text = md.renderer.rules.text;
  md.renderer.rules.text = (...args) => (text?.(...args) ?? md.utils.escapeHtml(args[0][args[1]]?.content ?? "")).replaceAll("{{", "&#123;&#123;");

  const fence = md.renderer.rules.fence;
  md.renderer.rules.fence = (...args) => {
    const token = args[0][args[1]];
    if (token?.info.trim() === "mermaid") return `<Mermaid code="${encodeURIComponent(token.content)}" />`;
    return fence?.(...args) ?? "";
  };
};

export default defineConfig({
  title: product,
  description: sentence,
  lang: "en",
  base,
  srcExclude: ["reports/**"],
  rewrites: { "README.md": "overview.md" },
  // http://127.0.0.1:7400 is the address of the reader's own server.
  ignoreDeadLinks: "localhostLinks",
  head: [["link", { rel: "icon", type: "image/svg+xml", href: image("../packages/web/public/favicon.svg") }]],
  sitemap: { hostname: address },
  // Else the start page loads twenty pages of the docs in the background.
  router: { prefetchLinks: false },
  transformHead: ({ pageData, assets }) => {
    if (pageData.relativePath === "404.md") return [];
    const url = address + pageData.relativePath.replace(/(^|\/)index\.md$/, "$1").replace(/\.md$/, ".html");
    const canonical: HeadConfig = ["link", { rel: "canonical", href: url }];
    if (pageData.relativePath !== "index.md") return [canonical];
    const picture = `${address}share.png`;
    const meta = (name: string, content: string): HeadConfig => ["meta", { [name.startsWith("og:") ? "property" : "name"]: name, content }];
    // Without the preload the text jumps when the fonts arrive.
    const fonts = assets.filter((file) => /(figtree|red-hat-mono)-latin-wght-normal\.[^/]*\.woff2$/.test(file));
    return [
      canonical,
      ...fonts.map((href): HeadConfig => ["link", { rel: "preload", as: "font", type: "font/woff2", crossorigin: "", href }]),
      meta("og:type", "website"),
      meta("og:site_name", product),
      meta("og:title", pageData.title),
      meta("og:description", sentence),
      meta("og:url", url),
      meta("og:image", picture),
      meta("og:image:width", "1200"),
      meta("og:image:height", "630"),
      meta("og:image:alt", `${pageData.frontmatter.hero.text} 112.5 cents: somebody decided what the customer pays.`),
      meta("twitter:card", "summary_large_image"),
      ["script", { type: "application/ld+json" }, JSON.stringify({
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        name: product,
        description: sentence,
        url,
        image: picture,
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Linux",
        license: "https://www.apache.org/licenses/LICENSE-2.0",
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
      })],
    ];
  },
  // html: false shows <name> and similar words in the text as they are; Vue would read them as components.
  markdown: { html: false, anchor: { slugify }, config },
  // Mermaid is one large chunk, loaded only on a page with a diagram.
  vite: { build: { chunkSizeWarningLimit: 1000 }, plugins: [licences()] },
  themeConfig: {
    logo,
    // The logo holds the name.
    siteTitle: false,
    search: {
      provider: "local",
      options: {
        miniSearch: {
          options: {
            // The default splits at "_", so BRT_HOST would find every BRT_ variable. A name counts as a whole too.
            tokenize: (text: string) => [...text.split(/[\n\r\p{Z}\p{P}]+/u), ...(text.match(/\w+_\w+/g) ?? [])],
          },
          searchOptions: {
            // The architecture and the UI notes hold most of the words of these docs. Guides and reference come first.
            boostDocument: (id: string) => (/\/(architecture|development\/)/.test(id) ? 0.3 : /\/reference\//.test(id) ? 0.8 : 1),
          },
        },
      },
    },
    nav: [
      { text: "Get started", link: "/guides/quick-start" },
      { text: "Daily work", link: "/guides/ticket-runs" },
      { text: "Operate", link: "/guides/deploy-orchestrator" },
      { text: "Reference", link: "/reference/configuration" },
    ],
    sidebar: menu,
    outline: { level: [2, 3], label: "On this page" },
    socialLinks: [{ icon: "github", link: repo }],
    notFound: { title: "This page does not exist", quote: "The address is wrong, or the page has moved. The search at the top knows every page.", linkText: "Go to the start page", linkLabel: "Go to the start page" },
  },
});
