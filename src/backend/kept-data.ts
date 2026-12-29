import { linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import { parseStoredJson } from "./atomic-json-file";
import { isMissingFileError } from "./file-errors";

const logger = createOpenBotLogger("kept-data");

export const KEPT_DATA_FOLDER = "kept-data";
const DATABASE = "openbot.db";
const WAL = `${DATABASE}-wal`;
const REFRESH_MS = 60_000;

interface FileIdentity {
  id: string;
  size: bigint;
  modified: bigint;
}

export class KeptData {
  readonly #dataPath: string;
  readonly #folder: string;
  readonly #files: readonly string[];
  readonly #notRestored = new Set<string>();
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(dataPath: string, files: readonly string[]) {
    this.#dataPath = dataPath;
    this.#folder = join(dataPath, KEPT_DATA_FOLDER);
    this.#files = files;
  }

  restore(): string[] {
    const restored = this.#restoreDatabase() ? [DATABASE] : [];
    for (const name of this.#files) if (this.#restoreFile(name)) restored.push(name);
    if (restored.length > 0) logger.warn(`Restored missing data files: ${restored.join(", ")}.`);
    return restored;
  }

  start(): void {
    this.keep();
    this.#timer ??= setInterval(() => this.keep(), REFRESH_MS);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    this.keep();
  }

  keep(): void {
    try {
      if (!this.#keepDatabase()) return;
      for (const name of this.#files) this.#keepFile(name);
    } catch (error) {
      logger.warn("Could not keep a second name for the data files.", toLogValue(error));
    }
  }

  #source(name: string): string {
    return join(this.#dataPath, name);
  }

  #kept(name: string): string {
    return join(this.#folder, name);
  }

  #restoreFile(name: string): boolean {
    try {
      if (identity(this.#source(name)) || !identity(this.#kept(name))) return false;
      if (!holdsJson(this.#kept(name))) {
        this.#setAsideFile(name);
        return false;
      }
      linkSync(this.#kept(name), this.#source(name));
      return true;
    } catch (error) {
      this.#notRestored.add(name);
      logger.warn(`Could not restore ${name}.`, toLogValue(error));
      return false;
    }
  }

  #restoreDatabase(): boolean {
    const database = this.#source(DATABASE);
    const wal = this.#source(WAL);
    const kept = identity(this.#kept(DATABASE));
    const current = identity(database);
    if (!kept) return false;
    if (current && (current.id === kept.id || holdsWorkspace(database))) {
      if (current.id === kept.id && !identity(wal)) rmSync(this.#kept(WAL), { force: true });
      return false;
    }
    const keptWal = identity(this.#kept(WAL));
    const currentWal = identity(wal);
    const stamp = this.#stamp();
    if (current?.size === 0n) rmSync(database);
    else if (current) this.#setAside(database, `unused-${stamp}.db`);
    if (currentWal && currentWal.id !== keptWal?.id && (current || keptWal))
      this.#setAside(wal, `unused-${stamp}.db-wal`);
    rmSync(this.#source(`${DATABASE}-shm`), { force: true });
    if (keptWal && currentWal?.id !== keptWal.id) linkSync(this.#kept(WAL), wal);
    linkSync(this.#kept(DATABASE), database);
    return true;
  }

  #keepDatabase(): boolean {
    const current = identity(this.#source(DATABASE));
    if (!current) return false;
    const kept = identity(this.#kept(DATABASE));
    if (kept && kept.id !== current.id) {
      if (!holdsWorkspace(this.#source(DATABASE))) return false;
      this.#retire(kept, current);
    }
    if (kept?.id !== current.id) this.#link(DATABASE);
    if (identity(this.#source(WAL))) this.#keepFile(WAL);
    else rmSync(this.#kept(WAL), { force: true });
    return true;
  }

  #retire(kept: FileIdentity, current: FileIdentity): void {
    const keptWal = identity(this.#kept(WAL));
    if (!keptWal && kept.size === current.size && kept.modified === current.modified) {
      rmSync(this.#kept(DATABASE), { force: true });
      return;
    }
    const stamp = this.#stamp();
    if (keptWal) this.#setAside(this.#kept(WAL), `earlier-${stamp}.db-wal`);
    this.#setAside(this.#kept(DATABASE), `earlier-${stamp}.db`);
    logger.warn(`Another file replaced the database. The earlier one is earlier-${stamp}.db in ${KEPT_DATA_FOLDER}.`);
  }

  #keepFile(name: string): void {
    const current = identity(this.#source(name));
    if (!current || identity(this.#kept(name))?.id === current.id) return;
    if (this.#notRestored.has(name)) this.#setAsideFile(name);
    else rmSync(this.#kept(name), { force: true });
    this.#notRestored.delete(name);
    this.#link(name);
  }

  #link(name: string): void {
    mkdirSync(this.#folder, { recursive: true, mode: 0o700 });
    linkSync(this.#source(name), this.#kept(name));
  }

  #setAside(path: string, name: string): void {
    renameSync(path, join(this.#folder, name));
  }

  #setAsideFile(name: string): void {
    this.#setAside(this.#kept(name), `earlier-${this.#stamp()}-${name}`);
  }

  #stamp(): string {
    return new Date().toISOString().replaceAll(":", "-");
  }
}

export function agentFoldersWithoutData(agentsRoot: string): number {
  try {
    return readdirSync(agentsRoot, { withFileTypes: true }).filter(
      (entry) => entry.isDirectory() && !entry.name.startsWith("."),
    ).length;
  } catch (error) {
    if (!isMissingFileError(error)) logger.warn("Could not read the agent folders.", toLogValue(error));
    return 0;
  }
}

function identity(path: string): FileIdentity | null {
  try {
    const file = statSync(path, { bigint: true });
    return { id: `${file.dev}:${file.ino}`, size: file.size, modified: file.mtimeNs };
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function holdsJson(path: string): boolean {
  const text = readFileSync(path, "utf8");
  try {
    parseStoredJson(path, text, (value) => value);
    return true;
  } catch {
    return false;
  }
}

function holdsWorkspace(path: string): boolean {
  if (identity(path)?.size === 0n) return false;
  const url = pathToFileURL(path);
  url.searchParams.set("immutable", "1");
  try {
    const database = new DatabaseSync(url, { readOnly: true });
    try {
      return (
        database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'").get() !==
        undefined
      );
    } finally {
      database.close();
    }
  } catch (error) {
    logger.warn("Could not read the current database before a restore.", toLogValue(error));
    return true;
  }
}
