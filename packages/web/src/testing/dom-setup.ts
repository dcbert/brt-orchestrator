// Runs before every test file. jsdom has no ResizeObserver; Radix measures some controls (checkbox, switch) with it.
// A test that needs sizes stubs its own.
if (typeof window !== "undefined" && typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// findBy and waitFor give up after 1 s by default, which is too short on a busy machine.
if (typeof window !== "undefined") {
  const { configure } = await import("@testing-library/react");
  configure({ asyncUtilTimeout: 5000 });
}
