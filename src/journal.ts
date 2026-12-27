/**
 * The complete history of a session, one JSON record per line, appended and never trimmed: every
 * recorded bus event with its full content, and what each request sent to the model. The trace is
 * the bounded view the panel draws; the journal is what an export hands to the user.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Record_ = { type: string; created: number; id?: string; data: unknown };

export const journalPath = (dir: string, sessionId: string) =>
  join(dir, `${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}.journal.jsonl`);

export function appendJournal(dir: string, sessionId: string, record: Record_) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(journalPath(dir, sessionId), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

/** The records as JSON texts; a line cut short by a crash is dropped. */
export function readJournal(dir: string, sessionId: string): string[] {
  let text: string;
  try {
    text = readFileSync(journalPath(dir, sessionId), "utf8");
  } catch {
    return [];
  }
  return text.split("\n").filter((line) => line.startsWith("{") && line.endsWith("}"));
}
