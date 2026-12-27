/**
 * OpenCode V2 server plugin: listens to the session bus, keeps a trajectory per session and
 * serves it to the Rune panel over RPC. It never calls a model and adds nothing to the context.
 *
 * OpenCode sets the plugin up once per project location, while every instance receives the
 * events of every session: the instances of a process share one store.
 */
import { statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Plugin } from "@opencode/plugin";
import { analyze, type Entry, summarize } from "./analyze.js";
import { dataset, otlp } from "./convert.js";
import { downloadPath, exporter } from "./export.js";
import { appendJournal, journalPath, readJournal } from "./journal.js";
import { mergeStats } from "./metrics.js";
import {
  debouncedDetailWriter,
  debouncedWriter,
  listTraces,
  migrateLegacy,
  readDetails,
  readTrace,
  removeSession,
  sanitizeFolder,
  traceDirectory,
} from "./persist.js";
import { addSecret, learnSecrets, redact } from "./redact.js";
import { ObservabiliteRpc, type StatsOutput } from "./rpc.js";
import { gpuSampler, isLocalUrl, probeMachine } from "./runtime.js";
import { type BusEvent, type ModelInfo, promptText, TrajectoryStore, view } from "./trajectory.js";

export function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function entries(dir: string, sessionId: string): Entry[] {
  return readJournal(dir, sessionId).flatMap((line) => {
    try {
      return [JSON.parse(line) as Entry];
    } catch {
      return [];
    }
  });
}

const size = (path: string) => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};
const COMPARED = 15;

function createShared(dir: string) {
  migrateLegacy();
  learnSecrets();
  sanitizeFolder(dir);
  const writer = debouncedWriter(dir);
  const details = debouncedDetailWriter(dir);
  const store = new TrajectoryStore(
    (trace) => writer.schedule(trace),
    (id, map) => details.schedule(id, map),
  );
  store.readFull = (id) => readDetails(dir, id);
  store.readTrace = (id) => readTrace(dir, id);
  store.onRecord = (id, record) => {
    try {
      appendJournal(dir, id, record);
    } catch (error) {
      console.warn("[opencode-observabilite] journal write failed", error);
    }
  };
  const exports = exporter();
  const gpu = gpuSampler();
  const analyses = new Map<string, { key: string; value: ReturnType<typeof analyze> }>();
  const models = new Map<string, ModelInfo>();
  const localProviders = new Map<string, string>();
  store.modelInfo = (providerID, modelID) => models.get(`${providerID}/${modelID}`);
  return { dir, store, writer, details, models, localProviders, exports, gpu, analyses, users: 0 };
}

type Shared = ReturnType<typeof createShared>;
// Keyed by build, so a reload after an update never reuses the previous code's store.
const BUILD = statSync(fileURLToPath(new URL(import.meta.url))).mtimeMs;
const KEY = Symbol.for(`opencode-observabilite@${BUILD}`);
const host = globalThis as { [KEY]?: Map<string, Shared> };
host[KEY] ??= new Map();
const registry = host[KEY];

export const ObservabilitePlugin = Plugin.define({
  id: "opencode-observabilite.server",
  async setup(ctx) {
    const dir = traceDirectory();
    const shared = registry.get(dir) ?? createShared(dir);
    registry.set(dir, shared);
    shared.users++;
    const { store, writer, details } = shared;

    /** Which providers are local, and each model's context window. */
    let refreshing: Promise<void> | undefined;
    const refreshModels = () => {
      refreshing ??= (async () => {
        const list = await ctx.model?.list();
        for (const model of list?.data ?? []) {
          addSecret((model.settings as { apiKey?: unknown } | undefined)?.apiKey);
          // Only credential headers: others carry names such as the client's.
          for (const [name, value] of Object.entries(model.headers ?? {}))
            if (/authorization|api-?key|token|secret/i.test(name)) addSecret(value);
          const url = (model.settings as { baseURL?: unknown } | undefined)?.baseURL;
          const local = isLocalUrl(url);
          if (local) shared.localProviders.set(model.providerID, url as string);
          shared.models.set(`${model.providerID}/${model.id}`, {
            local,
            context: model.limit?.context || undefined,
          });
        }
      })()
        .catch((error) => console.warn("[opencode-observabilite] model list failed", error))
        .finally(() => {
          refreshing = undefined;
        });
      return refreshing;
    };
    void refreshModels();

    await ctx.tool.hook("execute.before", (event) => {
      store.setToolName(String(event.id), event.tool, String(event.sessionID));
    });

    await ctx.session.hook("prompt", (event) => {
      const text = promptText(event.prompt);
      if (text) store.prompt(String(event.sessionID), text);
    });

    // What the model is given: system prompt, tools and generation options. Read, never changed.
    await ctx.session.hook("context", (event) => {
      try {
        store.context(String(event.sessionID), {
          agent: event.agent,
          model: event.model,
          system: event.system,
          tools: event.tools,
          options: event.options,
        });
      } catch (error) {
        console.warn("[opencode-observabilite] context capture failed", error);
      }
    });

    const stats: StatsOutput = {
      loadedAt: Date.now(),
      events: 0,
      recorded: 0,
      sessions: store.traces.size,
      subscription: "open",
    };

    const sessionModels = (sessionID: string) =>
      mergeStats(
        [store.get(sessionID), ...store.children(sessionID)].flatMap((t) =>
          Object.values(t?.models ?? {}),
        ),
      );

    const family = (sessionID: string) => [
      sessionID,
      ...store.children(sessionID).map((c) => c.sessionId),
    ];

    /** Recomputed only when a journal grew. */
    const analysis = (sessionID: string) => {
      const ids = family(sessionID);
      const key = ids.map((id) => `${id}:${size(journalPath(dir, id))}`).join();
      const cached = shared.analyses.get(sessionID);
      if (cached?.key === key) return cached.value;
      const [main, ...subagents] = ids.map((id) => entries(dir, id));
      const value = analyze(main, store.get(sessionID), subagents);
      shared.analyses.clear();
      shared.analyses.set(sessionID, { key, value });
      return value;
    };

    /** The GPU curves of a local request, and what served it, kept for later comparison. */
    const measureLocal = (type: string, data: Record<string, unknown>) => {
      const sessionID = String(data.sessionID);
      if (type === "session.step.started") {
        const provider = (data.model as { providerID?: string } | undefined)?.providerID;
        if (provider && shared.localProviders.has(provider)) shared.gpu.start(sessionID);
        return;
      }
      if (type !== "session.step.ended" && type !== "session.step.failed") return;
      const span = [...(store.get(sessionID)?.spans ?? [])]
        .reverse()
        .find((s) => s.kind === "step");
      if (!span?.local) return;
      const samples = shared.gpu.stop(sessionID);
      void probeMachine(shared.localProviders)
        .then((machine) =>
          appendJournal(dir, sessionID, {
            type: "observability.environment",
            created: Date.now(),
            data: {
              sessionID,
              assistantMessageID: data.assistantMessageID,
              ...machine,
              samples,
            },
          }),
        )
        .catch((error) => console.warn("[opencode-observabilite] machine read failed", error));
    };

    await ctx.rpc.register(ObservabiliteRpc, {
      stats: async () => toJson({ ...stats, sessions: store.traces.size }),
      // OpenCode encodes RPC output as strict JSON, which rejects undefined fields.
      trace: async (input) => {
        const now = Date.now();
        const current = store.get(input.sessionID);
        const updated = Math.max(
          current?.updatedAt ?? 0,
          ...store.children(input.sessionID).map((c) => c.updatedAt),
        );
        if (current && input.since !== undefined && input.since >= updated)
          return toJson({
            trace: null,
            now,
            version: updated,
            unchanged: true,
            live: store.live(input.sessionID),
          });
        return toJson({ trace: view(store, input.sessionID), now, version: updated });
      },
      models: async (input) => toJson({ models: sessionModels(input.sessionID) }),
      export: async (input) => {
        if (input.step === "start") return { path: shared.exports.start(input.info) };
        const path = String(input.path);
        if (input.step === "messages") shared.exports.messages(path, input.messages ?? []);
        else {
          await refreshModels();
          const ids = [input.sessionID, ...store.children(input.sessionID).map((c) => c.sessionId)];
          shared.exports.end(
            path,
            ids.map((id) => ({ trace: store.get(id) ?? null, journal: readJournal(dir, id) })),
            {
              models: sessionModels(input.sessionID),
              machine: await probeMachine(shared.localProviders),
            },
          );
        }
        return { path };
      },
      machine: async () => {
        await refreshModels();
        return toJson(await probeMachine(shared.localProviders));
      },
      analyze: async (input) => toJson(analysis(input.sessionID)),
      rate: async (input) => ({
        saved: store.rate(input.sessionID, input.spanId, input.rating),
      }),
      compare: async (input) => {
        const current = store.get(input.sessionID);
        const other = input.other ? store.get(input.other) : undefined;
        return toJson({
          current: current && summarize(current),
          other: other && summarize(other),
          sessions: listTraces(dir, COMPARED + 1)
            .filter((t) => t.sessionId !== input.sessionID)
            .slice(0, COMPARED)
            .map((t) => ({ id: t.sessionId, title: t.title, updatedAt: t.updatedAt })),
        });
      },
      convert: async (input) => {
        const journals = family(input.sessionID).map((id) => ({
          sessionID: id,
          entries: entries(dir, id),
        }));
        const title = store.get(input.sessionID)?.title;
        if (input.format === "otlp") {
          const path = downloadPath(title, "otel", "json");
          writeFileSync(path, redact(JSON.stringify(otlp(journals))), { mode: 0o600 });
          return { path };
        }
        const lines = journals.flatMap((j) => dataset(j.entries));
        const path = downloadPath(title, "exemples", "jsonl");
        writeFileSync(path, lines.map((l) => `${redact(l)}\n`).join(""), { mode: 0o600 });
        return { path };
      },
      detail: async (input) => toJson({ detail: store.fullDetail(input.sessionID, input.spanId) }),
    });

    const events = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: events.signal })) {
        stats.events++;
        stats.lastEvent = { type: String(event.type), at: Date.now() };
        // One malformed event or stored trace must never end the subscription.
        try {
          if (String(event.type) === "session.deleted") {
            const id = String((event as { data?: { sessionID?: unknown } }).data?.sessionID);
            store.remove(id);
            writer.cancel(id);
            details.cancel(id);
            removeSession(dir, id);
          } else {
            if (String(event.type) === "model.updated") void refreshModels();
            if (store.apply(event as unknown as BusEvent)) {
              stats.recorded++;
              measureLocal(String(event.type), (event as unknown as BusEvent).data ?? {});
            }
          }
        } catch (error) {
          stats.failures = (stats.failures ?? 0) + 1;
          stats.error = String((error as Error)?.message ?? error);
        }
      }
      stats.subscription = "closed";
    })().catch((error) => {
      stats.subscription = "failed";
      stats.error = String(error?.message ?? error);
      if (!events.signal.aborted)
        console.warn("[opencode-observabilite] event subscription stopped", error);
    });

    return () => {
      events.abort();
      writer.flush();
      details.flush();
      if (--shared.users === 0) {
        shared.gpu.clear();
        registry.delete(dir);
      }
    };
  },
});

export default ObservabilitePlugin;
