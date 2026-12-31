/* global process, console, URL */
// Checks the built start page (docs/.vitepress/dist/index.html) against the rules of docs/development/website.md.
// Run it after `npm run build`. It needs no package.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const docs = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(docs, ".vitepress/dist");
const theme = join(docs, ".vitepress/theme/landing");
const base = process.env.DOCS_BASE ?? "/";
const problems = [];
const check = (ok, text) => ok || problems.push(text);

const page = readFileSync(join(dist, "index.html"), "utf8");
const tags = (name) => [...page.matchAll(new RegExp(`<${name}\\b[^>]*>`, "g"))].map((m) => m[0]);
const attribute = (tag, name) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
const file = (url) => join(dist, url.slice(base.length).replace(/[#?].*$/, ""));
const zipped = (path) => gzipSync(readFileSync(path)).length;
const kb = (bytes) => `${(bytes / 1000).toFixed(1)} KB`;

// One headline, and it is the one of index.md.
const text = (html) => html.replace(/<(script|style)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;|\u00a0/g, " ").replace(/\s+/g, " ").trim();
const headline = /^ {2}text: "(.+)"$/m.exec(readFileSync(join(docs, "index.md"), "utf8"))?.[1];
const headings = [...page.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)].map((m) => text(m[1]));
check(headings.length === 1 && headings[0] === headline, `The page needs one h1 with "${headline}", it has: ${headings.join(" | ")}`);

// Nothing comes from another server.
const loaded = [...tags("script").map((t) => attribute(t, "src")), ...tags("img").map((t) => attribute(t, "src")), ...tags("link").filter((t) => /rel="[^"]*(stylesheet|preload|icon)/.test(t)).map((t) => attribute(t, "href"))].filter((url) => url !== undefined);
for (const url of loaded) check(url.startsWith("data:") || (url.startsWith(base) && !url.startsWith("//")), `The page loads something from another place: ${url}`);
const styles = tags("link").filter((t) => /rel="[^"]*stylesheet/.test(t)).map((t) => attribute(t, "href"));
for (const url of styles) check(!/url\(["']?(https?:)?\/\//.test(readFileSync(file(url), "utf8")), `A style sheet loads something from another server: ${url}`);

// Every link of the page leads to a file of the site, or to the repo.
for (const tag of tags("a")) {
  const url = attribute(tag, "href") ?? "";
  if (url.startsWith("#")) check(page.includes(`id="${url.slice(1)}"`), `No element has the id of the link ${url}`);
  else if (/^https?:/.test(url)) check(url.startsWith("https://github.com/dcbert/brt-orchestrator"), `A link goes to another site: ${url}`);
  else {
    const { pathname } = new URL(url, `http://localhost${base}`);
    const target = pathname === base ? join(dist, "index.html") : file(pathname);
    check(pathname.startsWith(base) && existsSync(target) && statSync(target).isFile(), `A link goes nowhere: ${url}`);
  }
}

// Pictures keep their place, load late and are not heavy. One visitor gets one theme and one width. A picture without
// a file for tablets has one file for tablets and wide windows.
const pictures = tags("img").filter((t) => !attribute(t, "src").startsWith("data:"));
check(pictures.length > 0, "The page has no picture.");
const sources = pictures.map((tag) => attribute(tag, "src"));
const SIZES = ["wide", "tablet", "phone"];
const weight = Object.fromEntries(["light", "dark"].flatMap((theme) => SIZES.map((size) => [`${theme} ${size}`, 0])));
for (const tag of pictures) {
  const src = attribute(tag, "src");
  for (const name of ["width", "height", "alt"]) check(attribute(tag, name), `The picture ${src} has no ${name}.`);
  check(attribute(tag, "loading") === "lazy", `The picture ${src} does not load late.`);
  if (!existsSync(file(src))) check(false, `The picture ${src} does not exist.`);
  else {
    const own = SIZES.find((name) => src.includes(`-${name}.`)) ?? "wide";
    const sizes = own === "wide" && !sources.includes(src.replace(".webp", "-tablet.webp")) ? ["wide", "tablet"] : [own];
    for (const theme of ["light", "dark"]) if (!src.includes(theme === "light" ? "-dark" : "-light")) for (const size of sizes) weight[`${theme} ${size}`] += statSync(file(src)).size;
  }
}
for (const [key, bytes] of Object.entries(weight)) check(bytes <= 250_000, `The pictures for "${key}" have ${kb(bytes)}, the limit is 250 KB.`);

// The first load: style sheets, scripts and the preloaded fonts, compressed as a server sends them.
const chunk = readdirSync(join(dist, "assets/chunks")).find((name) => /^Landing\..*\.js$/.test(name));
const first = new Set([...loaded.filter((url) => !url.startsWith("data:") && !/\.webp$/.test(url)), ...tags("link").filter((t) => /rel="modulepreload"/.test(t)).map((t) => attribute(t, "href"))].map(file));
if (chunk === undefined) check(false, "The script of the page was not found.");
else first.add(join(dist, "assets/chunks", chunk));
const total = gzipSync(page).length + [...first].reduce((sum, path) => sum + (path.endsWith(".woff2") ? statSync(path).size : zipped(path)), 0);
check(total <= 200_000, `The first load has ${kb(total)}, the limit is 200 KB.`);
const own = chunk === undefined ? 0 : zipped(join(dist, "assets/chunks", chunk));
check(own <= 13_000, `The script of the page has ${kb(own)}, the limit is 13 KB.`);

// For search engines and shared links.
const meta = (name) => tags("meta").map((t) => (attribute(t, "property") ?? attribute(t, "name")) === name && attribute(t, "content")).find(Boolean);
for (const name of ["description", "og:title", "og:description", "og:url", "twitter:card"]) check(meta(name), `The page has no ${name}.`);
const share = join(dist, "share.png");
check(meta("og:image")?.endsWith("/share.png") && existsSync(share), "The picture for shared links is missing.");
if (existsSync(share)) {
  const png = readFileSync(share);
  check(png.readUInt32BE(16) === 1200 && png.readUInt32BE(20) === 630, "The picture for shared links is not 1200 x 630.");
}
check(/<link rel="canonical" href="https:/.test(page), "The page has no canonical address.");

// The look of the page. The reasons are in docs/development/website.md.
const css = readFileSync(join(theme, "landing.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
let depth = 0;
let start = 0;
for (let i = 0; i < css.length; i++) {
  if (css[i] === "{" && depth++ === 0)
    for (const rule of css.slice(start, i).split(",").map((part) => part.trim()))
      check(/^(\.ld( \.landing)?|(\.dark|html:not\(\.dark\)) \.ld .*|@media print|@keyframes ld-[a-z]+)$/.test(rule), `landing.css has a rule outside .ld: ${rule}`);
  if (css[i] === "}" && --depth === 0) start = i + 1;
}
for (const [pattern, name] of [[/gradient\(/, "a gradient"], [/blur\(|backdrop-filter/, "a blur"], [/\binfinite\b/, "an animation without an end"], [/scroll-snap/, "scroll-snap"], [/uppercase/, "text in capitals"], [/drop-shadow|text-shadow/, "a shadow"]]) check(!pattern.test(css), `landing.css has ${name}.`);
for (const shadow of css.matchAll(/box-shadow:([^;]+);/g)) check(/^ (none|0 0 0 )/.test(shadow[1]), `landing.css has a soft shadow:${shadow[1]}`);
for (const name of readdirSync(theme).filter((n) => /\.(vue|ts)$/.test(n))) check(!/mousemove|pointermove|"wheel"|@wheel|setInterval/.test(readFileSync(join(theme, name), "utf8")), `${name} listens to the pointer or the wheel, or repeats something.`);

const words = text(page);
check(!words.includes("—"), "The text has a long dash.");
for (const word of ["supercharge", "seamless", "effortless", "unleash", "revolutionary", "powerful", "next-level", "10x", "autonomous", "while you sleep", "software factory"]) check(!words.toLowerCase().includes(word), `The text has the word "${word}".`);

if (problems.length > 0) {
  console.error(problems.map((p) => `- ${p}`).join("\n"));
  process.exit(1);
}
console.log(`The start page is right. First load ${kb(total)}, own script ${kb(own)}, pictures at most ${kb(Math.max(...Object.values(weight)))}.`);
