import type * as Fs from "node:fs";

// Called after each write of a file, with its path: a test can look at the disk at that moment. A temporary file does
// not count before it has its name.
export const disk: { written: ((path: string) => void) | undefined } = { written: undefined };

/** For vi.mock("node:fs"): the real one, and `disk` hears of its writes. */
export function watched(real: typeof Fs): typeof Fs {
  const after = <A extends unknown[]>(write: (...args: A) => void, path: (...args: A) => unknown) => (...args: A): void => {
    write(...args);
    const at = String(path(...args));
    if (!at.endsWith(".tmp")) disk.written?.(at);
  };
  return {
    ...real,
    writeFileSync: after(real.writeFileSync, (path) => path),
    appendFileSync: after(real.appendFileSync, (path) => path),
    renameSync: after(real.renameSync, (_from, to) => to),
  };
}
