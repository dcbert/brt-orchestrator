// The shop as an own process that the test can kill: node child.js <checkout> <config json> <control url> <start ms> <minutes>
const [checkout, config, control, start, minutes] = process.argv.slice(2);
const { createContext } = await import(`${checkout}/src/context.js`);
const { runDueJobs } = await import(`${checkout}/src/worker.js`);
let now = Number(start);
const ctx = createContext(JSON.parse(config), { clock: () => new Date(now), log: () => {} });
for (let i = 0; i < Number(minutes); i += 1) {
  now += 60_000;
  await fetch(`${control}/${now}`);
  await runDueJobs(ctx);
}
