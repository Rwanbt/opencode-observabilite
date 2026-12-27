import { analyze, type Entry, summarize } from "../../src/analyze.js";
import { mergeStats } from "../../src/metrics.js";
import { TrajectoryStore, view } from "../../src/trajectory.js";
import { modelInfo, replay, scenario, T0 } from "../fixtures/scenario.js";

/** A replayed store that keeps its journals in memory, as the plugin does on disk. */
export function journaledStore() {
  const store = new TrajectoryStore();
  const journals = new Map<string, Entry[]>();
  store.modelInfo = modelInfo;
  store.onRecord = (id, record) => journals.set(id, [...(journals.get(id) ?? []), record as Entry]);
  return { store, journals };
}

/** The fictional session, with what its requests sent to the model. */
export function analysedScenario() {
  const journaled = journaledStore();
  journaled.store.context(
    "ses_parent",
    {
      system: [{ text: "Tu es un agent de développement.\n" + "Règle. ".repeat(3_000) }],
      tools: {
        read: { description: "Lit un fichier. ".repeat(200) },
        bash: { description: "Shell" },
      },
      options: { maxTokens: 32_000 },
    },
    T0 + 150,
  );
  replay(journaled.store, scenario({}));
  return journaled;
}

/** The server's answers for a replayed store, with a fictional local machine. */
export function overviewRpc(store: TrajectoryStore, journals = new Map<string, Entry[]>()) {
  return async (method: string, input: unknown) => {
    const { sessionID, other, spanId, rating } = input as {
      sessionID: string;
      other?: string;
      spanId?: string;
      rating?: "good" | "bad";
    };
    const main = () => store.get(sessionID) as NonNullable<ReturnType<TrajectoryStore["get"]>>;
    const output =
      method === "models"
        ? {
            models: mergeStats(
              [...store.traces.values()].flatMap((t) => Object.values(t.models ?? {})),
            ),
            sessions: store.traces.size,
          }
        : method === "analyze"
          ? analyze(
              journals.get(sessionID) ?? [],
              store.get(sessionID),
              store.children(sessionID).map((c) => journals.get(c.sessionId) ?? []),
            )
          : method === "compare"
            ? {
                current: summarize(main()),
                other: other
                  ? { ...summarize(main()), sessionID: other, title: "Même tâche, autre modèle" }
                  : undefined,
                sessions: [{ id: "ses_other", title: "Même tâche, autre modèle", updatedAt: T0 }],
              }
            : method === "rate"
              ? { saved: store.rate(sessionID, String(spanId), rating) }
              : method === "convert"
                ? { path: "/home/alice/Téléchargements/exemples.jsonl" }
                : method === "machine"
                  ? {
                      gpus: [
                        {
                          name: "NVIDIA GeForce RTX 4070 Laptop GPU",
                          usedMiB: 6_500,
                          totalMiB: 8_188,
                          utilization: 87,
                          temperature: 68,
                        },
                      ],
                      servers: [
                        {
                          url: "http://127.0.0.1:11434",
                          providers: ["ollama"],
                          kind: "ollama",
                          models: [
                            {
                              name: "qwen3:30b-a3b-instruct-q4_K_M",
                              context: 32_768,
                              quantization: "Q4_K_M",
                              sizeBytes: 18_600_000_000,
                              vramBytes: 6_300_000_000,
                            },
                          ],
                        },
                        {
                          url: "http://127.0.0.1:8083",
                          providers: ["local"],
                          kind: "offline",
                          models: [],
                        },
                      ],
                    }
                  : { trace: view(store, sessionID), now: T0 + 30_000 };
    return { ok: true, json: { output } };
  };
}
