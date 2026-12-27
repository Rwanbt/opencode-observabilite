import { mergeStats } from "../../src/metrics.js";
import { type TrajectoryStore, view } from "../../src/trajectory.js";
import { T0 } from "../fixtures/scenario.js";

/** The server's answers for a replayed store, with a fictional local machine. */
export function overviewRpc(store: TrajectoryStore) {
  return async (method: string, input: unknown) => {
    const output =
      method === "models"
        ? {
            models: mergeStats(
              [...store.traces.values()].flatMap((t) => Object.values(t.models ?? {})),
            ),
            sessions: store.traces.size,
          }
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
                { url: "http://127.0.0.1:8083", providers: ["local"], kind: "offline", models: [] },
              ],
            }
          : { trace: view(store, (input as { sessionID: string }).sessionID), now: T0 + 30_000 };
    return { ok: true, json: { output } };
  };
}
