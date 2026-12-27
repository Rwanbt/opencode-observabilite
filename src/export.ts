/**
 * Writes a session export to the downloads folder: the conversation as OpenCode stores it, then
 * what the plugin measured. The panel sends the messages page by page, so no size limit applies.
 */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redact, sanitize } from "./redact.js";

export function downloadsDirectory(env = process.env): string {
  if (env.OPENCODE_OBSERVABILITE_EXPORTS) return env.OPENCODE_OBSERVABILITE_EXPORTS;
  try {
    const dirs = readFileSync(join(homedir(), ".config", "user-dirs.dirs"), "utf8");
    const dir = /^XDG_DOWNLOAD_DIR="(.+)"$/m.exec(dirs)?.[1];
    if (dir) return dir.replace("$HOME", homedir());
  } catch {}
  return join(homedir(), "Downloads");
}

type Open = { path: string; messages: number };

/** A new file in the downloads folder, named after the session. */
export function downloadPath(
  title: unknown,
  kind: string,
  extension: string,
  env = process.env,
): string {
  const dir = downloadsDirectory(env);
  mkdirSync(dir, { recursive: true });
  const slug = redact(String(title ?? "session"))
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  return join(dir, `${slug || "session"}-${kind}-${stamp}.${extension}`);
}

export function exporter() {
  const open = new Map<string, Open>();
  const get = (path: string) => {
    const file = open.get(path);
    if (!file) throw new Error("Export inconnu : relancez-le.");
    return file;
  };
  return {
    start(info: unknown, env = process.env): string {
      const title = (info as { title?: unknown } | undefined)?.title;
      const path = downloadPath(title, "observabilite", "json", env);
      writeFileSync(
        path,
        `{"format":"opencode-observabilite/1","exportedAt":"${new Date().toISOString()}","info":${JSON.stringify(sanitize(info ?? {}))},"messages":[`,
        { mode: 0o600 },
      );
      open.set(path, { path, messages: 0 });
      return path;
    },
    messages(path: string, page: unknown[]) {
      const file = get(path);
      for (const message of page)
        appendFileSync(path, `${file.messages++ ? "," : ""}${JSON.stringify(sanitize(message))}`);
    },
    /** Closes the file with each session's trace and journal (JSON texts). */
    end(path: string, sessions: Array<{ trace: unknown; journal: string[] }>, rest: object) {
      get(path);
      appendFileSync(path, `],"observability":{"sessions":[`);
      sessions.forEach(({ trace, journal }, i) => {
        appendFileSync(
          path,
          `${i ? "," : ""}{"trace":${JSON.stringify(sanitize(trace))},"journal":[`,
        );
        journal.forEach((line, j) => {
          appendFileSync(path, `${j ? "," : ""}${redact(line)}`);
        });
        appendFileSync(path, "]}");
      });
      appendFileSync(path, `],${JSON.stringify(sanitize(rest)).slice(1)}}`);
      open.delete(path);
    },
  };
}
