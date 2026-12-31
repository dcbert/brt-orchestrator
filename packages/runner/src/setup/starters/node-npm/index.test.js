const test = require("node:test");
const assert = require("node:assert");
test("adds", () => assert.equal(require("./index.js").add(1, 2), 3));
