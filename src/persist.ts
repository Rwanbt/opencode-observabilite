import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { journalPath } from "./journal.js";
import { readsSecrets, sanitize, WITHHELD } from "./redact.js";
import type { FullDetail, Trace } from "./trajectory.js";

/** One JSON file per session, so a restart keeps the trajectories already seen. Never pruned. */
export function traceDirectory(env = process.env): string {
  const base = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return env.OPENCODE_OBSERVABILITE_DIR || join(base, "opencode-observabilite", "traces");
}

/** Takes over the history kept under the plugin's former name. */
export function migrateLegacy(env = process.env) {
  if (env.OPENCODE_OBSERVABILITE_DIR) return;
  const base = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const next = join(base, "opencode-observabilite");
  const old = join(base, "opencode-trajectoire");
  try {
    if (!existsSync(next) && existsSync(old)) renameSync(old, next);
  } catch (error) {
    console.warn("[opencode-observabilite] migration failed", error);
  }
}

const safe = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "_");

export function writeTrace(dir: string, trace: Trace) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${safe(trace.sessionId)}.json`);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(trace), { mode: 0o600 });
  renameSync(tmp, path);
}

export function readTrace(dir: string, sessionId: string): Trace | undefined {
  try {
    const trace = JSON.parse(readFileSync(join(dir, `${safe(sessionId)}.json`), "utf8"));
    return trace && typeof trace === "object" ? trace : undefined;
  } catch {
    return undefined;
  }
}

/** The most recently active sessions, subagents aside. */
export function listTraces(dir: string, limit: number): Trace[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const recent = names
    .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  const out: Trace[] = [];
  for (const { name } of recent) {
    const trace = readTrace(dir, name.slice(0, -".json".length));
    if (trace?.sessionId && !trace.parentId && Array.isArray(trace.spans)) out.push(trace);
    if (out.length >= limit) break;
  }
  return out;
}

/** Rewrites what earlier versions saved, once, so no credential stays in the folder. */
export function sanitizeFolder(dir: string) {
  const marker = join(dir, ".sanitized-2");
  if (existsSync(marker)) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (name.endsWith(".tmp")) rmSync(path, { force: true });
      else if (name.endsWith(".json") || name.endsWith(".detail")) {
        let data = JSON.parse(readFileSync(path, "utf8"));
        // Stored spans keep their input as text: withhold the outputs of secret reads.
        for (const span of data.spans ?? [])
          if (span.kind === "tool" && readsSecrets(span.input ?? span.detail)) {
            span.output = WITHHELD;
            data.withheld = [...(data.withheld ?? []), span.id];
          }
        data = sanitize(data);
        writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
      }
    } catch (error) {
      console.warn("[opencode-observabilite] could not sanitize", name, error);
    }
  }
  // The full outputs of those reads live in the sidecar.
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    const sidecar = join(dir, name.replace(/\.json$/, ".detail"));
    try {
      const { withheld } = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (!withheld) continue;
      const details = JSON.parse(readFileSync(sidecar, "utf8"));
      for (const id of withheld) if (details[id]?.output) details[id].output = WITHHELD;
      writeFileSync(sidecar, JSON.stringify(details), { mode: 0o600 });
    } catch {}
  }
  writeFileSync(marker, "", { mode: 0o600 });
}

export function removeSession(dir: string, sessionId: string) {
  for (const path of [
    join(dir, `${safe(sessionId)}.json`),
    detailPath(dir, sessionId),
    journalPath(dir, sessionId),
  ])
    rmSync(path, { force: true });
}

/** Batches writes: a busy session emits many events per second. */
export function debouncedWriter(dir: string, delayMs = 1500) {
  const pending = new Map<string, Trace>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    for (const trace of pending.values()) {
      try {
        writeTrace(dir, trace);
      } catch (error) {
        console.warn("[opencode-observabilite] write failed", error);
      }
    }
    pending.clear();
  };
  return {
    schedule(trace: Trace) {
      pending.set(trace.sessionId, trace);
      timer ??= setTimeout(flush, delayMs);
    },
    cancel(sessionId: string) {
      pending.delete(sessionId);
    },
    flush() {
      if (timer) clearTimeout(timer);
      flush();
    },
  };
}

/** Full inputs and outputs live in a sidecar file, so the trace itself stays small. */
export function detailPath(dir: string, sessionId: string) {
  return join(dir, `${safe(sessionId)}.detail`);
}

export function writeDetails(dir: string, sessionId: string, details: Map<string, FullDetail>) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = detailPath(dir, sessionId);
  writeFileSync(`${path}.${process.pid}.tmp`, JSON.stringify(Object.fromEntries(details)), {
    mode: 0o600,
  });
  renameSync(`${path}.${process.pid}.tmp`, path);
}

export function readDetails(
  dir: string,
  sessionId: string,
): Record<string, FullDetail> | undefined {
  try {
    return JSON.parse(readFileSync(detailPath(dir, sessionId), "utf8"));
  } catch {
    return undefined;
  }
}

/** Batches sidecar writes per session. */
export function debouncedDetailWriter(dir: string, delayMs = 1500) {
  const pending = new Map<string, Map<string, FullDetail>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    for (const [id, details] of pending) {
      try {
        writeDetails(dir, id, details);
      } catch (error) {
        console.warn("[opencode-observabilite] detail write failed", error);
      }
    }
    pending.clear();
  };
  return {
    schedule(sessionId: string, details: Map<string, FullDetail>) {
      pending.set(sessionId, details);
      timer ??= setTimeout(flush, delayMs);
    },
    cancel(sessionId: string) {
      pending.delete(sessionId);
    },
    flush() {
      if (timer) clearTimeout(timer);
      flush();
    },
  };
}
