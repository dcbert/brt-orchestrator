import type * as Fs from "node:fs";
import { basename, dirname, join } from "node:path";

interface Inode {
  data: string;
  synced: number;
}
type NameOp = { set?: [string, Inode]; drop?: string };
type Disk = Map<string, string>;

// A folder on a disk that keeps only what had an fsync: the bytes of a file by one of the file, its name by one of the folder.
export const powerCut = {
  dir: "",
  now: new Map<string, Inode>(),
  safe: new Map<string, Inode>(),
  open: [] as NameOp[],
  syncs: 0,
  after: undefined as (() => void) | undefined,
  // "half": a write fails after half of its data. "fail": an fsync fails.
  fault: undefined as ((what: "write" | "fsync") => boolean) | undefined,
  // The process ends after so many more file operations: they throw from then on, and restarted() starts the next one.
  killIn: Infinity,
  killed: false,
  put: undefined as ((files: Disk) => void) | undefined,

  watch(dir: string): void {
    Object.assign(this, { dir, now: new Map(), safe: new Map(), open: [], syncs: 0, after: undefined, fault: undefined, killIn: Infinity, killed: false });
  },

  // The next process sees every write of the killed one, also what has no fsync yet.
  restarted(): void {
    Object.assign(this, { killIn: Infinity, killed: false, fault: undefined });
    this.put?.(new Map([...this.now].map(([name, { data }]) => [name, data])));
  },

  cut(files: Disk): void {
    Object.assign(this, { killIn: Infinity, killed: false, fault: undefined, open: [], now: new Map([...files].map(([name, data]) => [name, { data, synced: data.length }])) });
    this.safe = new Map(this.now);
    this.put?.(files);
  },

  // What the folder can hold after a cut at this moment.
  outcomes(): Disk[] {
    const kept: NameOp[][] = [];
    for (let n = 0; n <= this.open.length; n++) kept.push(this.open.slice(0, n));
    for (let n = 0; n < this.open.length - 1; n++) kept.push(this.open.filter((_, i) => i !== n));
    return kept.flatMap((ops) => {
      const names = new Map(this.safe);
      for (const { set, drop } of ops) {
        if (set) names.set(...set);
        if (drop !== undefined) names.delete(drop);
      }
      return [0, 0.5, 1].map((part) => new Map([...names].map(([name, { data, synced }]) => [name, data.slice(0, synced + Math.floor((data.length - synced) * part))])));
    });
  },
};

/** For vi.mock("node:fs"): the real one, and `powerCut` follows its folder. */
export function followed(real: typeof Fs): typeof Fs {
  const fds = new Map<number, string>();
  const mine = (path: unknown): string | null => (powerCut.dir !== "" && dirname(String(path)) === powerCut.dir ? basename(String(path)) : null);
  powerCut.put = (files) => {
    for (const name of real.readdirSync(powerCut.dir)) real.rmSync(join(powerCut.dir, name));
    for (const [name, data] of files) real.writeFileSync(join(powerCut.dir, name), data);
  };
  const alive = (path: unknown): void => {
    if (powerCut.killed && (mine(path) !== null || path === powerCut.dir)) throw new Error("killed");
  };
  const did = (): void => {
    powerCut.after?.();
    if (--powerCut.killIn > 0) return;
    powerCut.killed = true;
    throw new Error("killed");
  };
  const fails = (what: "write" | "fsync", path: unknown): boolean => (mine(path) !== null || path === powerCut.dir) && powerCut.fault?.(what) === true;
  const name = (op: NameOp): void => {
    if (op.set) powerCut.now.set(...op.set);
    if (op.drop !== undefined) powerCut.now.delete(op.drop);
    powerCut.open.push(op);
  };
  const sync = (path: string): void => {
    alive(path);
    if (fails("fsync", path)) throw new Error("EIO");
    powerCut.syncs++;
    if (path === powerCut.dir) {
      powerCut.safe = new Map(powerCut.now);
      powerCut.open = [];
    }
    const inode = powerCut.now.get(mine(path) ?? "");
    if (inode) inode.synced = inode.data.length;
    did();
  };
  const write = (path: Fs.PathOrFileDescriptor, data: unknown, options: Fs.WriteFileOptions | undefined, append: boolean): void => {
    alive(path);
    const half = fails("write", path);
    if (half) data = String(data).slice(0, String(data).length / 2);
    (append ? real.appendFileSync : real.writeFileSync)(path, data as string, options);
    const file = mine(path);
    if (file === null) return;
    let inode = powerCut.now.get(file);
    if (!inode) {
      inode = { data: "", synced: 0 };
      name({ set: [file, inode] });
      did();
    }
    if (!append) Object.assign(inode, { data: "", synced: 0 });
    inode.data += String(data);
    did();
    if (half) throw new Error("ENOSPC");
    if ((options as { flush?: boolean } | undefined)?.flush === true) sync(join(powerCut.dir, file));
  };
  const remove = (path: unknown): void => {
    const file = mine(path);
    if (file === null || !powerCut.now.has(file)) return;
    name({ drop: file });
    did();
  };
  return {
    ...real,
    writeFileSync: (...args: Parameters<typeof Fs.writeFileSync>) => write(args[0], args[1], args[2], false),
    appendFileSync: (...args: Parameters<typeof Fs.appendFileSync>) => write(args[0], args[1], args[2], true),
    renameSync: (from: Fs.PathLike, to: Fs.PathLike) => {
      alive(from);
      real.renameSync(from, to);
      const [a, b] = [mine(from), mine(to)];
      const inode = powerCut.now.get(a ?? "");
      if (a === null || b === null || !inode) return;
      name({ set: [b, inode], drop: a });
      did();
    },
    rmSync: (...args: Parameters<typeof Fs.rmSync>) => (alive(args[0]), real.rmSync(...args), remove(args[0])),
    openSync: (...args: Parameters<typeof Fs.openSync>) => {
      const fd = real.openSync(...args);
      fds.set(fd, String(args[0]));
      return fd;
    },
    closeSync: (fd: number) => (fds.delete(fd), real.closeSync(fd)),
    fsyncSync: (fd: number) => (real.fsyncSync(fd), sync(fds.get(fd) ?? "")),
  } as typeof Fs;
}
