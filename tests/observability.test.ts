import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mergeStats, speedOf } from "../src/metrics.js";
import { detailPath, removeSession, writeDetails, writeTrace } from "../src/persist.js";
import plugin from "../src/plugin.js";
import { isLocalUrl, parseGpus, probeServer } from "../src/runtime.js";
import { type BusEvent, TrajectoryStore } from "../src/trajectory.js";
import { CHILD, modelInfo, PARENT, replay, scenario } from "./fixtures/scenario.js";

const tokens = { input: 3000, output: 400, reasoning: 100, cacheRead: 9000, cacheWrite: 0 };
const S = "ses_a";
const ev = (id: string, type: string, created: number, data: object = {}): BusEvent => ({
  id,
  type,
  created,
  data: { sessionID: S, ...data },
});

const measured = () => {
  const store = new TrajectoryStore();
  store.modelInfo = modelInfo;
  replay(store, scenario());
  return store;
};

describe("speed", () => {
  it("derives reading and writing speeds from the stream timestamps", () => {
    const s = speedOf({ start: 0, firstToken: 1000, streamEnd: 6000, tokens });
    expect(s).toMatchObject({ ttft: 1000, read: 3000, write: 100 });
  });

  it("publishes nothing it cannot measure", () => {
    expect(speedOf({ start: 0, streamEnd: 10, tokens })).toEqual({});
    expect(speedOf({ start: 0, firstToken: 9, streamEnd: 20, tokens })).toEqual({ ttft: 9 });
    expect(
      speedOf({ start: 0, firstToken: 900, streamEnd: 5000, tokens, hiddenReasoning: true }),
    ).toEqual({});
  });

  it("stops the clock when the stream ends, not when the tools have run", () => {
    const step = measured()
      .get(PARENT)
      ?.spans.find((x) => x.kind === "step");
    // Stream 300 → 3150 ms; the step itself only ends at 7200 ms, after the tools.
    expect(step?.speed?.write).toBeCloseTo(1100 / 2.85, 3);
    expect(step?.end).toBeGreaterThan(step?.streamEnd ?? 0);
  });

  it("totals each model, local and cloud, across sessions", () => {
    const store = measured();
    const all = mergeStats(
      [PARENT, CHILD].flatMap((id) => Object.values(store.get(id)?.models ?? {})),
    );
    expect(all.map((m) => [m.providerID, m.model, m.local, m.requests])).toEqual([
      ["anthropic", "claude-opus", false, 3],
      ["ollama", "qwen", true, 1],
    ]);
    expect(all[1]).toMatchObject({ context: 32_768, lastPrompt: 3000 });
  });

  it("counts an event once when several plugin instances deliver it", () => {
    const store = new TrajectoryStore();
    const events = [
      ev("1", "session.step.started", 0, { model: { id: "q", providerID: "p" } }),
      ev("2", "session.text.delta", 500, { delta: "abcdefgh" }),
      ev("3", "session.step.streamed", 2000),
      ev("4", "session.step.ended", 2100, { cost: 1, tokens: { input: 10, output: 30 } }),
    ];
    for (const e of events) {
      store.apply(e);
      store.apply(e);
    }
    const trace = store.get(S);
    expect(trace?.totals).toMatchObject({ steps: 1, cost: 1 });
    expect(trace?.models?.["p/q"]).toMatchObject({ requests: 1, ttftMs: 500, writeMs: 1500 });
  });

  it("follows a running request through its stream fragments without saving each one", () => {
    let saved = 0;
    const store = new TrajectoryStore(() => saved++);
    store.apply(ev("1", "session.step.started", 0, { model: { id: "q" } }));
    store.apply(ev("2", "session.reasoning.delta", 400, { delta: "abcd" }));
    store.apply(ev("3", "session.tool.input.delta", 500, { delta: "efgh" }));
    expect(store.get(S)?.spans[0]).toMatchObject({ firstToken: 400, liveChars: 8 });
    expect(saved).toBe(1);
  });

  it("takes the first token from OpenCode when it announces it", () => {
    const store = new TrajectoryStore();
    store.apply(ev("1", "session.step.started", 0, { model: { id: "q" } }));
    store.apply(ev("2", "session.step.first-token", 300));
    store.apply(ev("3", "session.text.started", 900));
    expect(store.get(S)?.spans[0].firstToken).toBe(300);
  });

  it("marks an interrupted run as such, not as a success", () => {
    const store = new TrajectoryStore();
    store.apply(ev("1", "session.step.started", 0, { model: { id: "q" } }));
    store.apply(ev("2", "session.execution.interrupted", 9, { reason: "user" }));
    expect(store.get(S)?.status).toBe("stopped");
    expect(store.get(S)?.spans[0].status).toBe("stopped");
  });

  it("gives a subagent the prompt it was started with, once", () => {
    const store = new TrajectoryStore();
    store.apply(ev("1", "session.tool.input.started", 0, { id: "c", name: "subagent" }));
    store.apply(ev("2", "session.tool.called", 1, { id: "c", input: { prompt: "Cherche" } }));
    store.apply({ type: "session.created", created: 2, data: { sessionID: "k", parentID: S } });
    store.prompt("k", "Cherche", 3);
    expect(store.get("k")?.turns).toMatchObject([{ prompt: "Cherche" }]);
    expect(store.get("k")?.spans.filter((x) => x.kind === "user")).toHaveLength(1);
  });

  it("reads shell events as OpenCode sends them", () => {
    const store = new TrajectoryStore();
    store.apply(ev("1", "session.shell.started", 0, { shell: { id: "s", command: "make" } }));
    store.apply(ev("2", "session.shell.ended", 5, { shell: { id: "s", exit: 2 } }));
    expect(store.get(S)?.spans[0]).toMatchObject({ detail: "make", status: "error" });
  });
});

describe("local machine", () => {
  it("tells local servers from cloud ones", () => {
    for (const url of ["http://127.0.0.1:8083/v1", "http://localhost:1234", "http://192.168.1.9"])
      expect(isLocalUrl(url)).toBe(true);
    for (const url of ["https://api.anthropic.com/v1", "http://10.example.com", "", undefined])
      expect(isLocalUrl(url)).toBe(false);
  });

  const answers = (routes: Record<string, string>) => async (url: string) =>
    routes[new URL(url).pathname];

  it("reads what Ollama, LM Studio and llama.cpp have loaded", async () => {
    const ollama = await probeServer(
      "http://h",
      ["o"],
      answers({
        "/api/ps": JSON.stringify({
          models: [{ name: "qwen", size: 100, size_vram: 80, context_length: 8192 }],
        }),
      }),
    );
    expect(ollama).toMatchObject({ kind: "ollama", models: [{ vramBytes: 80, context: 8192 }] });
    const studio = await probeServer(
      "http://h",
      [],
      answers({
        "/api/v0/models": JSON.stringify({
          data: [
            { id: "a", state: "loaded" },
            { id: "b", state: "not-loaded" },
          ],
        }),
      }),
    );
    expect(studio.models.map((m) => m.name)).toEqual(["a"]);
    const llama = await probeServer(
      "http://h",
      [],
      answers({
        "/props": JSON.stringify({
          model_path: "/m/q.gguf",
          default_generation_settings: { n_ctx: 4096 },
        }),
        "/metrics": "# x\nllamacpp:predicted_tokens_seconds 42.5\n",
      }),
    );
    expect(llama).toMatchObject({ kind: "llamacpp", writeTps: 42.5, models: [{ name: "q.gguf" }] });
    expect((await probeServer("http://h", ["x"], answers({}))).kind).toBe("offline");
  });

  it("parses nvidia-smi", () => {
    expect(parseGpus("RTX, 13, 8188, [N/A], 46\n\n")).toEqual([
      { name: "RTX", usedMiB: 13, totalMiB: 8188, utilization: undefined, temperature: 46 },
    ]);
  });
});

describe("storage", () => {
  const dir = mkdtempSync(join(tmpdir(), "observabilite-"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("deletes a session's files, and reads saved details on demand", () => {
    const store = new TrajectoryStore();
    for (const id of ["old", "new"]) {
      store.prompt(id, "salut", 1);
      writeTrace(dir, store.get(id)!);
      writeDetails(dir, id, new Map([["x", { input: id }]]));
    }
    removeSession(dir, "old");
    expect(existsSync(join(dir, "old.json"))).toBe(false);
    expect(existsSync(detailPath(dir, "old"))).toBe(false);
    expect(existsSync(detailPath(dir, "new"))).toBe(true);
    const restored = new TrajectoryStore();
    restored.readFull = () => ({ [store.get("new")!.spans[0].id]: { input: "complet" } });
    restored.readTrace = () => structuredClone(store.get("new"));
    expect(restored.fullDetail("new", store.get("new")!.spans[0].id)?.input).toBe("complet");
  });

  it("shares one store between the instances of a process", async () => {
    process.env.OPENCODE_OBSERVABILITE_DIR = dir;
    const hooks: Array<(e: object) => void> = [];
    const handlers: any[] = [];
    const ctx = {
      tool: { hook: async () => {} },
      session: { hook: async (_n: string, fn: (e: object) => void) => void hooks.push(fn) },
      rpc: { register: async (_d: unknown, h: unknown) => void handlers.push(h) },
      event: {
        subscribe: () =>
          (async function* () {
            yield { type: "session.idle", data: {} };
          })(),
      },
    };
    const a = await plugin.setup(ctx as never);
    const b = await plugin.setup(ctx as never);
    hooks[0]({ sessionID: S, prompt: { text: "bonjour" } });
    const { trace } = await handlers[1].trace({ sessionID: S });
    expect(trace.turns[0].prompt).toBe("bonjour");
    a?.();
    b?.();
    delete process.env.OPENCODE_OBSERVABILITE_DIR;
  });
});
