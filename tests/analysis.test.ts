import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { analyze, type Entry, median, summarize } from "../src/analyze.js";
import { dataset, otlp } from "../src/convert.js";
import plugin from "../src/plugin.js";
import { gpuSampler } from "../src/runtime.js";
import { CHILD, PARENT, replay, scenario, T0 } from "./fixtures/scenario.js";
import { findAll, mount, type Node, texts } from "./rune/harness.js";
import { analysedScenario, journaledStore, overviewRpc } from "./rune/overview.js";

let clock = 0;
const e = (type: string, data: Record<string, unknown>): Entry => {
  clock += 100;
  return { type, data, created: clock };
};
const call = (id: string, name: string, input: unknown, fail = false, metadata?: object) => [
  e("session.tool.input.started", { id, name }),
  e("session.tool.called", { id, input }),
  e(fail ? "session.tool.failed" : "session.tool.success", {
    id,
    content: "ok",
    error: fail ? "boom" : undefined,
    metadata,
  }),
];
const request = (id: string, cacheRead: number, more: object = {}) =>
  e("observability.request", {
    assistantMessageID: id,
    model: "qwen",
    providerID: "ollama",
    start: clock,
    tokens: { input: 1_000, output: 50, reasoning: 0, cacheRead, cacheWrite: 0 },
    ...more,
  });
const titles = (entries: Entry[]) => analyze(entries, undefined).alerts.map((a) => a.title);

describe("analysis", () => {
  it("is quiet on a healthy session and says when nothing was recorded", () => {
    expect(analyze([], undefined)).toMatchObject({ alerts: [], recorded: false, context: null });
    expect(titles(call("a", "read", { path: "a" }))).toEqual([]);
  });

  it("flags loops, error streaks, failing tools and cut answers", () => {
    const loop = ["a", "b", "c"].flatMap((id) => call(id, "bash", { command: "make" }, true));
    const cut = [
      e("session.step.ended", { assistantMessageID: "m", rawFinish: "max_tokens" }),
      request("m", 0),
    ];
    expect(titles([...loop, ...cut])).toEqual([
      "1 réponse coupée",
      "Appel répété : boucle possible",
      "Erreurs en série",
      "bash échoue souvent",
    ]);
  });

  it("does not call a loop what a script or a later re-read does", () => {
    const inner = { toolCalls: [{ tool: "read", status: "completed", input: { path: "a" } }] };
    const scripts = ["1", "2", "3"].flatMap((id) =>
      call(id, "execute", { code: id }, false, inner),
    );
    const spread = ["a", "b", "c"].flatMap((id) => [
      ...call(id, "read", { path: "a" }),
      ...Array.from({ length: 8 }, (_, i) => call(`${id}${i}`, "grep", { i: `${id}${i}` })).flat(),
    ]);
    expect(titles([...scripts, ...spread])).toEqual([]);
  });

  it("shows a script that threw as an error", () => {
    const { store } = journaledStore();
    for (const [type, data] of [
      ["session.tool.called", { id: "x", input: {} }],
      ["session.tool.success", { id: "x", content: [], metadata: { error: true } }],
    ] as const)
      store.apply({ type, data: { sessionID: "s", ...data }, created: T0 });
    expect(store.get("s")?.spans[0].status).toBe("error");
    expect(store.get("s")?.totals.errors).toBe(1);
  });

  it("explains a lost cache and attaches the machine read after the request", () => {
    const rows = analyze(
      [
        e("request.context", { system: [{ text: "A" }], tools: {} }),
        request("m1", 9_000),
        e("request.context", { tools: { read: {} } }),
        request("m2", 0),
        e("observability.environment", {
          assistantMessageID: "m2",
          servers: [{ kind: "llamacpp", url: "http://127.0.0.1:8080", kvCache: 0.5, models: [] }],
          gpus: [{ name: "GPU", usedMiB: 1, totalMiB: 2 }],
          samples: [{ vram: 1, util: 90 }],
        }),
      ],
      undefined,
    ).requests;
    expect(rows[1].cacheLost).toBe("outils modifiés");
    expect(rows[1].environment).toEqual([
      "llamacpp · 127.0.0.1:8080 · cache KV 50 %",
      "GPU · 1 / 2 Mio",
    ]);
    expect(rows[1].gpu).toEqual([{ vram: 1, util: 90 }]);
  });

  it("counts a script's own calls and splits the context within the measured total", () => {
    const inner = { toolCalls: [{ tool: "shell", status: "error", input: { command: "x" } }] };
    const { store, journals } = analysedScenario();
    const main = journals.get(PARENT) ?? [];
    const out = analyze(
      [...main, ...call("x", "execute", { code: "1" }, false, inner)],
      store.get(PARENT),
      [call("y", "grep", {})],
    );
    expect(out.tools.find((t) => t.name === "shell")).toMatchObject({ inner: true, failures: 1 });
    expect(out.tools.map((t) => t.name)).toContain("grep");
    const parts = out.context?.parts ?? [];
    expect(parts.reduce((sum, p) => sum + p.tokens, 0)).toBe(out.context?.prompt);
    expect(parts.every((p) => p.tokens >= 0)).toBe(true);
    expect(out.context?.tools.map((t) => t.label)).toEqual(["read", "bash"]);
  });

  it("summarizes a run for comparison", () => {
    const { store } = analysedScenario();
    const s = summarize(store.get(PARENT) as never);
    expect(s).toMatchObject({ sessionID: PARENT, requests: 3, tools: 5, errors: 1 });
    expect(s.duration).toBe(12_150);
    expect(median([3, 1, 2])).toBe(2);
    expect(median([])).toBeUndefined();
  });
});

describe("exports", () => {
  it("keeps only rated answers, with the parallel calls in one message", () => {
    const { store, journals } = analysedScenario();
    expect(dataset(journals.get(PARENT) ?? [])).toEqual([]);
    expect(store.rate(PARENT, "text:m2:0", "good")).toBe(true);
    expect(store.rate(PARENT, "c1", "good")).toBe(false);
    const [line] = dataset(journals.get(PARENT) ?? []).map((l) => JSON.parse(l));
    expect(line).toMatchObject({ rating: "good", model: "claude-opus" });
    expect(line.messages.map((m: { role: string }) => m.role).slice(0, 3)).toEqual([
      "system",
      "user",
      "assistant",
    ]);
    store.rate(PARENT, "text:m2:0", undefined);
    expect(dataset(journals.get(PARENT) ?? [])).toEqual([]);
    const parallel = dataset([
      e("session.tool.called", { id: "1", input: {} }),
      e("session.tool.called", { id: "2", input: {} }),
      e("session.text.ended", { assistantMessageID: "m", ordinal: 0, text: "t" }),
      e("observability.rating", { spanId: "text:m:0", rating: "bad" }),
    ]);
    expect(JSON.parse(parallel[0]).messages[0].tool_calls).toHaveLength(2);
  });

  it("writes OpenTelemetry spans without any content", () => {
    const { journals } = analysedScenario();
    const out = JSON.stringify(
      otlp([PARENT, CHILD].map((id) => ({ sessionID: id, entries: journals.get(id) ?? [] }))),
    );
    expect(out).toContain("chat claude-opus");
    expect(out).toContain("execute_tool bash");
    expect(out).toContain("gen_ai.usage.input_tokens");
    expect(out).not.toContain("pnpm build");
    expect(out).not.toContain("Le build casse");
  });
});

describe("GPU sampling", () => {
  it("collects readings only while a request runs", async () => {
    vi.useFakeTimers();
    const gpu = { name: "g", usedMiB: 10, totalMiB: 20, utilization: 50 };
    const sampler = gpuSampler(async () => [gpu, { ...gpu, utilization: 80 }], 1_000);
    sampler.start("s");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(sampler.stop("s")).toEqual([
      { vram: 20, util: 80, temp: undefined },
      { vram: 20, util: 80, temp: undefined },
    ]);
    expect(sampler.stop("s")).toEqual([]);
    vi.useRealTimers();
  });
});

describe("server methods", () => {
  it("analyses, rates, compares and writes both formats from disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "observabilite-"));
    process.env.OPENCODE_OBSERVABILITE_DIR = dir;
    process.env.OPENCODE_OBSERVABILITE_EXPORTS = join(dir, "exports");
    let rpc: any;
    let done!: () => void;
    const drained = new Promise<void>((resolve) => {
      done = resolve;
    });
    const dispose = await plugin.setup({
      tool: { hook: async () => {} },
      session: { hook: async () => {} },
      rpc: {
        register: async (_d: unknown, h: unknown) => {
          rpc = h;
        },
      },
      event: {
        subscribe: () =>
          (async function* () {
            for (const [i, event] of scenario().entries())
              if (event.type !== "test.prompt") yield { ...event, id: String(i) };
            done();
          })(),
      },
    } as never);
    await drained;

    const analysis = await rpc.analyze({ sessionID: PARENT });
    expect(analysis.tools.map((t: { name: string }) => t.name)).toContain("grep");
    expect(analysis.requests).toHaveLength(3);
    expect(await rpc.rate({ sessionID: PARENT, spanId: "text:m2:0", rating: "bad" })).toEqual({
      saved: true,
    });
    expect((await rpc.analyze({ sessionID: PARENT })).ratings).toEqual({ good: 0, bad: 1 });
    const compare = await rpc.compare({ sessionID: PARENT });
    expect(compare.current.requests).toBe(3);
    expect(compare.sessions.map((s: { id: string }) => s.id)).not.toContain(CHILD);
    const rated = await rpc.convert({ sessionID: PARENT, format: "dataset" });
    expect(rated.path).toMatch(/-exemples-.*\.jsonl$/);
    expect(JSON.parse(readFileSync(rated.path, "utf8")).rating).toBe("bad");
    const spans = await rpc.convert({ sessionID: PARENT, format: "otlp" });
    expect(JSON.parse(readFileSync(spans.path, "utf8")).resourceSpans).toHaveLength(1);

    await dispose?.();
    delete process.env.OPENCODE_OBSERVABILITE_DIR;
    delete process.env.OPENCODE_OBSERVABILITE_EXPORTS;
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("panel", () => {
  const find = (n: Node | undefined, key: string) => findAll(n, (x) => x.props.key === key)[0];
  async function opened(journaled = analysedScenario()) {
    const m = mount({ now: 5_000_000, rpc: overviewRpc(journaled.store, journaled.journals) });
    const press = async (...keys: string[]) => {
      for (const key of keys) {
        (find(m.panel(), key).props.onPress as () => void)();
        m.panel();
        await m.flush();
        m.advance(10);
      }
    };
    m.panel();
    await m.flush();
    return { m, press, ...journaled };
  }

  it("shows the verdict first and keeps every detail closed until asked", async () => {
    const { m, press } = await opened();
    await press("page-analysis");
    const closed = texts(m.panel()).join("\n");
    expect(closed).toContain("Rien à signaler");
    for (const title of ["Contexte", "Outils", "Comparer"]) expect(closed).toContain(title);
    expect(closed).not.toContain("Définitions d’outils");
    await press("open-context", "open-tools");
    const open = texts(m.panel()).join("\n");
    expect(open).toContain("Définitions d’outils");
    expect(open).not.toContain("Outils les plus lourds");
    await press("context-detail");
    expect(texts(m.panel())).toContain("Outils les plus lourds");
  });

  it("opens a request's record from its row in the trace", async () => {
    const { m, press, store } = await opened();
    const step = store.get(PARENT)?.spans.find((x) => x.kind === "step")?.id as string;
    const row = texts(find(m.panel(), `request-${step}`)).join("\n");
    expect(row).toContain("1er token 100 ms");
    expect(row).toContain("lus");
    await press(`request-${step}`);
    const record = texts(m.panel()).join("\n");
    expect(record).toContain('{"maxTokens":32000}');
    expect(record).toContain("appel d’outil");
  });

  it("compares with another session and offers the rated export once rated", async () => {
    const { m, press } = await opened();
    await press("page-analysis", "open-compare", "compare-ses_other");
    expect(texts(m.panel())).toContain("Autre : Même tâche, autre modèle");
    await press("page-trace", "observabilite-export");
    expect(find(m.panel(), "export-dataset").props.disabled).toBe(true);
    await press("rec-text:m2:0", "rate-good");
    expect(find(m.panel(), "rate-good").props.selected).toBe(true);
    await press("export-dataset");
    expect(m.toasts).toEqual([["Fichier écrit", "/home/alice/Téléchargements/exemples.jsonl"]]);
  });

  it("lists what a script ran by itself", async () => {
    const journaled = journaledStore();
    replay(journaled.store, scenario());
    for (const event of [
      { type: "session.tool.input.started", data: { id: "x", name: "execute" } },
      { type: "session.tool.called", data: { id: "x", input: { code: "run()" } } },
      {
        type: "session.tool.success",
        data: {
          id: "x",
          content: [],
          metadata: {
            toolCalls: [
              { tool: "shell", status: "completed", input: { command: "pnpm test" } },
              { tool: "read", status: "error", input: { path: "absent.ts" } },
            ],
          },
        },
      },
    ])
      journaled.store.apply({
        ...event,
        created: T0 + 22_000,
        data: { sessionID: PARENT, ...event.data },
      });
    const { m, press } = await opened(journaled);
    expect(texts(m.panel()).join("\n")).toContain("2 appels, 1 échec · run()");
    await press("rec-x");
    const inner = texts(find(m.panel(), "inner-calls"));
    expect(inner).toEqual([
      "Appels internes (2)",
      "shell",
      "pnpm test",
      "read",
      "absent.ts",
      "erreur",
    ]);
  });
});
