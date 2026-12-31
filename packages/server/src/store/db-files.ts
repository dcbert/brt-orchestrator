import { accessSync, chmodSync, closeSync, constants, mkdirSync, openSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { dirname } from "node:path";

// The message says what to do; it needs no stack.
export class DatabasePathError extends Error {}

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

function statOf(path: string): Stats | null {
  try {
    return statSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

// SQLite puts the other two next to the file that a link leads to.
const databaseFiles = (path: string): string[] => ["", "-wal", "-shm"].map((end) => realpathSync(path) + end);

// The path is a link to a file that is not there yet.
function makeLinkTarget(path: string): void {
  try {
    closeSync(openSync(path, "a", 0o600));
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    throw new DatabasePathError(`BRT_DB is a link that leads to a folder that does not exist: ${path} -> ${readlinkSync(path)}. Make that folder, or remove the link`);
  }
}

function allowed(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch (error) {
    return errorCode(error) !== "EACCES";
  }
}

// The volume-owner step of the compose files cannot see a mount that only the server's service has.
function notAllowed(path: string): DatabasePathError {
  const folder = dirname(path);
  let owner: number | undefined;
  for (const file of [path, folder]) {
    try {
      owner ??= statSync(file).uid;
    } catch {
      // The folder above does not let this user look.
    }
  }
  const user = process.getuid?.();
  const first = `the server runs as user id ${user} and may not read and write ${path}${owner === undefined || owner === user ? "" : `, which belongs to user id ${owner}`}.`;
  if (folder !== "/data") return new DatabasePathError(`${first} Give the file and its folder to the user of the server.`);
  return new DatabasePathError(`${first}
With Docker Compose: a folder or volume that compose.override.yaml, or a changed compose file, mounts at /data for the service orchestrator must be mounted for the service volume-owner too. Add this to that file, with the same source as for orchestrator, then run: docker compose up -d --build --force-recreate
services:
  volume-owner:
    volumes:
      - <folder or volume>:/data
Other causes: docs/guides/docker.md, "A folder or volume of your own".`);
}

// Before SQLite opens the database, which would only say "unable to open database file".
export function prepareDatabaseFiles(path: string): void {
  try {
    ownerOnly(path);
  } catch (error) {
    if (errorCode(error) !== "EACCES") throw error;
    throw notAllowed(path);
  }
  const folder = dirname(realpathSync(path));
  if (!allowed(folder, constants.W_OK | constants.X_OK) || databaseFiles(path).some((file) => !allowed(file, constants.R_OK | constants.W_OK))) throw notAllowed(path);
}

// The -wal and -shm files get the mode of the main file. The mode of a folder that exists is left alone, because it
// can hold other things.
function ownerOnly(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    if (statOf(path) === null) makeLinkTarget(path);
  }
  for (const file of databaseFiles(path)) {
    const stats = statOf(file);
    if (stats === null || (stats.mode & 0o777) === 0o600) continue;
    try {
      chmodSync(file, 0o600);
    } catch (error) {
      // Not the owner, or a file system without modes: databaseWarnings says who can read the file. ENOENT: SQLite
      // removed the -wal or -shm file of a connection that closed.
      if (!["EPERM", "EROFS", "ENOTSUP", "ENOENT"].includes(errorCode(error) ?? "")) throw error;
    }
  }
}

// What other Unix users can do with the database, for the start log. Access lists (ACLs) are not read.
export function databaseWarnings(path: string): string[] {
  if (path === ":memory:") return [];
  const uid = process.getuid?.();
  const foreign = (stats: Stats): boolean => uid !== undefined && stats.uid !== uid && stats.uid !== 0;
  const warnings: string[] = [];
  for (const file of databaseFiles(path)) {
    const stats = statOf(file);
    if (stats !== null && ((stats.mode & 0o077) !== 0 || foreign(stats))) {
      warnings.push(`another Unix user can read ${file}, which holds every prompt and the hashes of the tokens; give it to the user of the server with mode 600`);
    }
  }
  for (const folder of new Set([realpathSync(dirname(path)), dirname(realpathSync(path))])) {
    const stats = statOf(folder);
    if (stats !== null && ((stats.mode & 0o022) !== 0 || foreign(stats))) {
      warnings.push(`another Unix user can write the folder ${folder} and so replace the database; put the database into a folder that only the user of the server can write`);
    }
  }
  return warnings;
}
