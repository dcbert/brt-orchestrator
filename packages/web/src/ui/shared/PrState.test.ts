import { describe, expect, it } from "vitest";
import { prLabel, prTitle } from "./PrState.tsx";

describe("change request labels", () => {
  it("names a GitHub pull request and a GitLab merge request by their number", () => {
    expect(prLabel("https://github.com/o/r/pull/12", undefined)).toBe("PR #12");
    expect(prLabel("https://github.com/o/r/pull/12", "github")).toBe("PR #12");
    expect(prLabel("https://gitlab.example.com/g/sub/r/-/merge_requests/12", "gitlab")).toBe("MR !12");
    expect(prTitle("https://github.com/o/r/pull/12", undefined)).toBe("Pull request #12");
    expect(prTitle("https://gitlab.example.com/g/sub/r/-/merge_requests/12", "gitlab")).toBe("Merge request !12");
  });

  it("falls back to the words when the URL is not of the forge's shape", () => {
    expect(prLabel("https://gitlab.example.com/g/r/-/merge_requests/3", undefined)).toBe("Pull request");
    expect(prLabel("https://github.com/o/r/pull/3", "gitlab")).toBe("Merge request");
    expect(prTitle("https://forge.example/x", "bitbucket")).toBe("Pull request");
  });
});
