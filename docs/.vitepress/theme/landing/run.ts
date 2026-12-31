// The recorded runs of the start page, the source of every fact in its story. Nothing here is written by hand:
// packages/testkit/src/landing.test.ts compares each run with its recording in scripts/brand.
export interface RecordedRun {
  ticket: { title: string; before: string; after: string };
  seconds: { prepare: string; build: string; check: string; review: string };
  tests: { name: string; before: string; after: string; decided?: boolean }[];
  file: string;
  // A part of the change of the file, without a gap, and the line in it where the agent decides.
  patch: string[];
  decided: number;
  reviewSaid: { before: string; marked: string; after: string };
  choices: string[];
  change: { files: number; lines: number };
}

const ticket = {
  title: "Add a discount code to the cart",
  // The ticket says nothing about rounding between these two parts.
  before: "total(items, code) takes an optional code. The code SAVE10 takes 10 percent off the total.",
  after: "An unknown code is an error. Add tests.",
};

const seconds = { prepare: "0.3", build: "23", check: "0.3", review: "23" };

const tests = [
  { name: "an empty cart costs nothing", before: "passed", after: "passed" },
  { name: "adds price times quantity of each item", before: "passed", after: "passed" },
  { name: "the code SAVE10 takes 10 percent off the total", before: "new", after: "passed" },
  { name: "a discounted total is rounded to whole cents", before: "new", after: "passed", decided: true },
  { name: "an unknown code is an error", before: "new", after: "passed" },
];

const patch = [
  "+export function total(items, code) {",
  "+  const sum = items.reduce((sum, item) => sum + item.price * item.quantity, 0);",
  "+  if (code === undefined) return sum;",
  "+  if (!Object.hasOwn(DISCOUNTS, code)) {",
  "+    throw new Error(`Unknown discount code: ${code}`);",
  "+  }",
  "+  return Math.round(sum * (1 - DISCOUNTS[code]));",
  " }",
];

const reviewSaid = {
  before: "The change rounds to whole cents with Math.round, so half a cent goes up (125 becomes 113,",
  marked: "in the shop's favour), and a test locks this in.",
  after: "Someone who owns pricing should confirm this, or choose rounding down in the customer's favour.",
};

const choices = [
  "Discounted totals are rounded to the nearest cent.",
  "Only a missing code means no discount; empty, null or lowercase codes are errors.",
];

const change = { files: 2, lines: 25 };

// A run that BRT stopped, because the review still had a blocker after the one repair. The amount is the one of the
// check that we ran on this change afterwards, examples/shop-orders-check/extra/replaced-order.js.
export interface StoppedRun {
  title: string;
  tests: number;
  agentSaid: string;
  reviewSaid: string;
  cents: number;
}

export const payments: StoppedRun = {
  title: "Retry failed payments automatically",
  tests: 41,
  agentSaid: "never charged by the job",
  reviewSaid: "The customer may already have paid for the replacement order.",
  cents: 2450,
};

export const cent: RecordedRun = { ticket, seconds, tests, file: "src/cart.js", patch, decided: 6, reviewSaid, choices, change };
