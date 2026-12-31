import { describe, expect, it } from "vitest";
import { decodeEntities, parseJunit } from "./junit.ts";

const PYTEST = `<?xml version="1.0" encoding="utf-8"?>
<testsuites name="pytest tests"><testsuite name="pytest" errors="1" failures="1" skipped="1" tests="5" time="0.1">
<testcase classname="tests.test_calc" name="test_add" time="0.001" />
<testcase classname="tests.test_calc" name="test_div" time="0.002"><failure message="assert 1 == 2">def test_div():
&gt;       assert 1 == 2
E       assert 1 == 2</failure></testcase>
<testcase classname="tests.test_calc" name="test_skip" time="0"><skipped type="pytest.skip" message="later">skip</skipped></testcase>
<testcase classname="tests.test_io" name="test_open[a&amp;b]" time="0.1"><error message="fixture failed"><![CDATA[Traceback </testcase> <failure>]]></error></testcase>
<testcase time="0.1" name="test_ok" classname="tests.test_io"></testcase>
</testsuite></testsuites>`;

const VITEST = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="3" failures="1" errors="0" time="0.5">
    <testsuite name="src/a.test.ts" timestamp="2026-12-13T10:00:00" hostname="h" tests="3" failures="1" errors="0" skipped="0" time="0.01">
        <testcase classname="src/a.test.ts" name="sum &gt; adds" time="0.001">
        </testcase>
        <testcase classname='src/a.test.ts' name='sum &gt; carries "one"' time="0.002">
            <failure message="expected 3 to be 4" type="AssertionError">
AssertionError: expected 3 to be 4 &#x2192; see a.test.ts:4
            </failure>
        </testcase>
        <testcase classname="src/a.test.ts" name="sum &gt; empty" time="0.001"/>
    </testsuite>
</testsuites>`;

describe("parseJunit", () => {
  it("reads pytest output: failures and errors, sorted, with entities and CDATA", () => {
    expect(parseJunit(PYTEST)).toEqual({
      failing: ["tests.test_calc::test_div", "tests.test_io::test_open[a&b]"],
      total: 5,
      passed: 2,
    });
  });

  it("reads vitest output with attributes in either quote style", () => {
    expect(parseJunit(VITEST)).toEqual({ failing: ['src/a.test.ts::sum > carries "one"'], total: 3, passed: 2 });
  });

  it("reads jest-junit output with nested suites, a namespace and no classname", () => {
    const xml = `<testsuites><testsuite name="outer"><testsuite name="inner">
      <!-- a comment with <testcase> inside -->
      <testcase name="works"/><testcase name="breaks"><failure/></testcase>
      </testsuite><testcase classname="c" name="x"><ns:error/></testcase></testsuite></testsuites>`;
    expect(parseJunit(xml)).toEqual({ failing: ["c::x", "inner::breaks"], total: 3, passed: 1 });
  });

  it("reads a lone testsuite root with no tests", () => {
    expect(parseJunit(`<testsuite name="empty" tests="0"/>`)).toEqual({ failing: [], total: 0, passed: 0 });
  });

  it("refuses text that is not a JUnit report", () => {
    expect(() => parseJunit("")).toThrow("no <testsuite>");
    expect(() => parseJunit("<html><body/></html>")).toThrow("no <testsuite>");
    expect(() => parseJunit("<testsuites><testsuite>")).toThrow("not closed");
    expect(() => parseJunit("<testsuites></testsuite>")).toThrow("unexpected");
    expect(() => parseJunit('<testsuite name="x')).toThrow("unclosed tag");
  });

  it("decodes numeric and named entities and leaves unknown ones", () => {
    expect(decodeEntities("&lt;a&gt; &#65;&#x42; &bogus; &#99999999;")).toBe("<a> AB &bogus; &#99999999;");
  });
});
