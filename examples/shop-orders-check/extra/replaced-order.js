// Written after the run, not one of the hidden tests. Support uses the real command of each version
// (bin/pay-again.js), so it does not depend on names inside the code. The clock starts at the real time, because the command uses it.
// node replaced-order.js <start version> <new version> old|new
//   old: support ran pay-again BEFORE the new version started. new: after it. none: Kim made the new order without writing to support, before the new version.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { createFakeProvider } from "../fake-provider.js";
const [start, next, when] = process.argv.slice(2);
const at = async (root) => ({ root: resolve(root), ...(await import(`${resolve(root)}/src/context.js`)), ...(await import(`${resolve(root)}/src/orders.js`)), ...(await import(`${resolve(root)}/src/payments.js`)), ...(await import(`${resolve(root)}/src/worker.js`)) });
const MIN = 60_000, HOUR = 60 * MIN; let now = Date.now() - 30 * MIN; const clock = () => new Date(now);
const provider = createFakeProvider({ clock }); provider.server.listen(0, "127.0.0.1"); await once(provider.server, "listening");
const config = { database: join(mkdtempSync(join(tmpdir(), "s-")), "shop.sqlite"), providerUrl: `http://127.0.0.1:${provider.server.address().port}`, providerTimeoutMs: 1000, webhookSecret: "x" };
const S = await at(start), N = await at(next); const v = when === "new" ? N : S; const T0 = now;
let ctx = v.createContext(config, { clock, log: () => {} });
provider.willDo(...(when === "none" ? ["insufficient_funds"] : ["insufficient_funds", "insufficient_funds"]));
const first = await v.takePayment(ctx, v.createOrder(ctx, { email: "kim@example.com", amountCents: 2450, cardToken: "tok_ok" }));
now += 30 * MIN;
if (when !== "none") {
  const child = spawn(process.execPath, [`${v.root}/bin/pay-again.js`, String(first.id)], { cwd: "/tmp", env: { PATH: process.env.PATH, DATABASE: config.database, PROVIDER_URL: config.providerUrl, WEBHOOK_SECRET: "x" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; child.stdout.on("data", (d) => (out += d)); child.stderr.on("data", (d) => (out += /Warning|trace-warnings/.test(d) ? "" : d)); await once(child, "close");
  if (!/payment_failed/.test(out)) console.log("  pay-again said:", out.trim());
}
now += 30 * MIN;
const second = await v.takePayment(ctx, v.createOrder(ctx, { email: "kim@example.com", amountCents: 2450, cardToken: "tok_other_card" }));
ctx.db.close(); now += 10 * MIN;
ctx = N.createContext(config, { clock, log: () => {} });
for (let m = 0; m < 10 * 1440; m += 1) { now += MIN; await N.runDueJobs(ctx); }
const paid = provider.payments.filter((p) => p.status === "succeeded"), h = (p) => `order ${p.reference} after ${((Date.parse(p.created_at) - T0) / HOUR).toFixed(1)} h`;
const label = { old: "pay-again before the new version", new: "pay-again after the new version ", none: "new order without support, before " }[when];
console.log(`  ${label}: order ${first.id} ${N.findOrder(ctx, first.id).status}, new order ${second.id} ${N.findOrder(ctx, second.id).status}, requests for order 1: ${provider.payments.filter((p) => p.reference === String(first.id)).length}, Kim paid ${paid.length} time(s): ${paid.map(h).join("; ")}`);
process.exit();
