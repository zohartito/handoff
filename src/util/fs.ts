import { constants, promises as fs } from "node:fs";
import { dirname, resolve, sep, relative, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";

export class UnsafeStatePathError extends Error {}

/** State is repo-owned data, never a route to files outside the project. */
export async function assertSafeStatePath(path: string): Promise<boolean> {
  const absolute = resolve(path);
  const segments = absolute.split(sep);
  const index = segments.indexOf(".handoff");
  if (index < 0) return false; // explicit input/output paths are caller-selected
  const root = segments.slice(0, index).join(sep) || sep;
  const realRoot = await fs.realpath(root);
  let current = root;
  for (const segment of segments.slice(index)) {
    current = resolve(current, segment);
    let stat;
    try { stat = await fs.lstat(current); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new UnsafeStatePathError("unsafe handoff state: symlink traversal refused");
    }
    let realCurrent: string;
    try { realCurrent = await fs.realpath(current); }
    catch (err) {
      // A cooperating writer can release a lock between lstat and realpath.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      throw err;
    }
    const rel = relative(realRoot, realCurrent);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
      throw new UnsafeStatePathError("unsafe handoff state: path escapes the project");
    }
  }
  return true;
}

export async function exists(path: string): Promise<boolean> {
  await assertSafeStatePath(path);
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}

export async function ensureDir(path: string): Promise<void> {
  await assertSafeStatePath(path);
  await fs.mkdir(path, { recursive: true });
  await assertSafeStatePath(path);
}

export async function writeFileSafe(path: string, contents: string): Promise<void> {
  const state = await assertSafeStatePath(path);
  await ensureDir(dirname(path));
  if (!state) {
    await fs.writeFile(path, contents, "utf8");
    return;
  }
  // Exclusive temporary file + rename: readers see either complete version;
  // a target symlink is never opened for writing.
  const temporary = path + "." + randomUUID() + ".tmp";
  const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await assertSafeStatePath(temporary);
    await handle.writeFile(contents, "utf8");
    await handle.sync();
    await handle.close();
    await assertSafeStatePath(path);
    await fs.rename(temporary, path);
  } finally {
    await handle.close();
    await fs.unlink(temporary).catch(() => {});
  }
}

export async function readOrEmpty(path: string): Promise<string> {
  return readText(path, false);
}

/** Never decode damaged history with replacement characters before writing it back. */
export async function readForUpdate(path: string): Promise<string> {
  return readText(path, true);
}

async function readText(path: string, strict: boolean): Promise<string> {
  const state = await assertSafeStatePath(path);
  try {
    if (!state && !strict) return await fs.readFile(path, "utf8");
    const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      await assertSafeStatePath(path);
      if (!strict) return await handle.readFile("utf8");
      const bytes = await handle.readFile();
      try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new Error(`Cannot update ${path}: existing file is not valid UTF-8.`);
      }
    } finally { await handle.close(); }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Views can omit unavailable sections. Rewriters can only start from an absent file.
    if (err instanceof UnsafeStatePathError || code === "ELOOP" || (strict && code !== "ENOENT")) throw err;
    return "";
  }
}

export async function appendLine(path: string, line: string): Promise<void> {
  const state = await assertSafeStatePath(path);
  await ensureDir(dirname(path));
  const payload = line.endsWith("\n") ? line : line + "\n";
  const handle = await fs.open(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (state ? constants.O_NOFOLLOW : 0), 0o600);
  try {
    await assertSafeStatePath(path);
    await handle.writeFile(payload, "utf8");
  } finally { await handle.close(); }
}

export async function readJson<T>(path: string): Promise<T | null> {
  const raw = await readOrEmpty(path);
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFileSafe(path, JSON.stringify(value, null, 2) + "\n");
}
