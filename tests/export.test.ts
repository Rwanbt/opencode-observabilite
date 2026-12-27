import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sanitizeFolder } from "../src/persist.js";
import plugin from "../src/plugin.js";
import { addSecret, MASK, readsSecrets, sanitize, WITHHELD } from "../src/redact.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "observabilite-"));
  process.env.OPENCODE_OBSERVABILITE_DIR = dir;
  process.env.OPENCODE_OBSERVABILITE_EXPORTS = join(dir, "exports");
});
afterEach(() => {
  delete process.env.OPENCODE_OBSERVABILITE_DIR;
  delete process.env.OPENCODE_OBSERVABILITE_EXPORTS;
  rmSync(dir, { recursive: true, force: true });
});

const all = (folder: string): string =>
  readdirSync(folder, { withFileTypes: true })
    .map((e) =>
      e.isDirectory() ? all(join(folder, e.name)) : readFileSync(join(folder, e.name), "utf8"),
    )
    .join("\n");

describe("secrets", () => {
  it("masks values the machine holds and common shapes", () => {
    addSecret("correct-horse-battery");
    for (const text of [
      "le mot est correct-horse-battery",
      "DB_PASSWORD=hunter22",
      '{"password": "hunter22"}',
      "postgres://alice:hunter22@db/x",
    ])
      expect(sanitize(text)).toContain(MASK);
    expect(sanitize({ apiKey: "abc" })).toEqual({ apiKey: MASK });
    expect(sanitize("const API_KEY = process.env.KEY")).not.toContain(MASK);
  });

  it("never learns an ordinary word as a secret", () => {
    addSecret("opencode");
    addSecret("lm-studio");
    for (const text of ["~/.config/opencode/x", "lm-studio", '"token": "Hugging Face"'])
      expect(sanitize(text)).toBe(text);
  });

  it("knows the files whose content is never kept", () => {
    for (const path of ["/a/.env", "cat .env.local", "~/.ssh/id_ed25519", "x/service.json"])
      expect(readsSecrets({ path })).toBe(true);
    for (const path of ["/a/.env.example", "src/environment.ts", "package.json"])
      expect(readsSecrets({ path })).toBe(false);
  });

  it("cleans what an earlier version had saved", () => {
    const span = { id: "c", kind: "tool", input: '{"path":"/a/.env"}', output: "PIN 1234" };
    writeFileSync(join(dir, "s.json"), JSON.stringify({ spans: [span] }));
    writeFileSync(join(dir, "s.detail"), JSON.stringify({ c: { output: "PIN 1234" } }));
    sanitizeFolder(dir);
    expect(all(dir)).not.toContain("PIN 1234");
    expect(all(dir)).toContain(WITHHELD);
  });
});

describe("complete history and export", () => {
  it("journals every event in full, captures the request and exports the session", async () => {
    const hooks = new Map<string, (e: object) => void>();
    let rpc: any;
    let done!: () => void;
    const drained = new Promise<void>((resolve) => {
      done = resolve;
    });
    const long = "x".repeat(300_000);
    const data = (more: object) => ({ sessionID: "s", ...more });
    const events = [
      { id: "1", type: "session.tool.input.started", data: data({ id: "c", name: "read" }) },
      { id: "2", type: "session.tool.called", data: data({ id: "c", input: { path: "a" } }) },
      { id: "3", type: "session.tool.success", data: data({ id: "c", content: long }) },
      { id: "4", type: "session.tool.called", data: data({ id: "e", input: { path: ".env" } }) },
      { id: "5", type: "session.tool.success", data: data({ id: "e", content: "PIN 1234" }) },
    ];
    await plugin.setup({
      tool: { hook: async () => {} },
      session: { hook: async (n: string, fn: (e: object) => void) => void hooks.set(n, fn) },
      rpc: {
        register: async (_d: unknown, h: unknown) => {
          rpc = h;
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            yield* events;
            done();
          })(),
      },
    } as never);
    await drained;
    const request = { sessionID: "s", system: [{ text: "Tu es un agent." }], tools: {} };
    hooks.get("context")?.({ ...request, options: { maxTokens: 9 } });
    hooks.get("context")?.({ ...request, options: { maxTokens: 8 } });

    const step = (step: string, more: object = {}) => rpc.export({ sessionID: "s", step, ...more });
    const { path } = await step("start", { info: { title: "Ma session" } });
    await step("messages", { path, messages: [{ role: "user", text: "DB_PASSWORD=hunter22" }] });
    await step("end", { path });
    const out = JSON.parse(readFileSync(path, "utf8"));
    expect(path).toContain("ma-session-observabilite-");
    expect(out.messages).toEqual([{ role: "user", text: `DB_PASSWORD=${MASK}` }]);
    const journal = out.observability.sessions[0].journal;
    expect(journal.map((r: { type: string }) => r.type)).toEqual([
      ...events.map((e) => e.type),
      "request.context",
      "request.context",
    ]);
    expect(journal.at(-1).data).toEqual({ sessionID: "s", options: { maxTokens: 8 } });
    expect(journal[2].data.content).toHaveLength(long.length);
    expect(all(dir)).not.toContain("PIN 1234");
  });
});
