/**
 * What only a local model user needs: which servers answer, what they have loaded, and how full
 * the GPU is. Read-only GETs to loopback or private addresses, and `nvidia-smi`.
 */
import { execFile } from "node:child_process";

export type LoadedModel = {
  name: string;
  context?: number;
  quantization?: string;
  sizeBytes?: number;
  vramBytes?: number;
};

export type LocalServer = {
  url: string;
  providers: string[];
  kind: "ollama" | "lmstudio" | "llamacpp" | "openai" | "offline";
  models: LoadedModel[];
  /** Averages measured by the server itself (llama.cpp with --metrics). */
  readTps?: number;
  writeTps?: number;
  /** Share of llama.cpp's KV cache in use, when the server reports it. */
  kvCache?: number;
};

export type Gpu = {
  name: string;
  usedMiB: number;
  totalMiB: number;
  utilization?: number;
  temperature?: number;
};

export type Machine = { servers: LocalServer[]; gpus: Gpu[] };

const DEFAULTS = ["http://127.0.0.1:11434", "http://127.0.0.1:1234"];
const TIMEOUT = 800;

export function isLocalUrl(url: unknown): boolean {
  if (typeof url !== "string") return false;
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return false;
  }
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    /\.(local|lan|internal|home\.arpa)$/.test(host) ||
    // A name without a dot only resolves on the local network.
    /^[a-z0-9-]+$/.test(host) ||
    /^f[cd][0-9a-f]{2}:/.test(host) ||
    // Tailscale and other carrier-grade NAT addresses.
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])(\.\d{1,3}){2}$/.test(host) ||
    /^(127|10)(\.\d{1,3}){3}$/.test(host) ||
    /^192\.168(\.\d{1,3}){2}$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}$/.test(host)
  );
}

const isLoopback = (url: string) => /\/\/(127\.|localhost|0\.0\.0\.0|\[::1\])/.test(url);

type Get = (url: string) => Promise<string | undefined>;

const httpGet: Get = async (url) => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
    // A server that asks for a key still answers: it is online.
    if (res.status === 401 || res.status === 403) return "";
    return res.ok ? await res.text() : undefined;
  } catch {
    return undefined;
  }
};

function json(text: string | undefined): any {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const metric = (text: string, name: string) => {
  const value = Number(new RegExp(`^llamacpp:${name}\\s+(\\S+)`, "m").exec(text)?.[1]);
  return value > 0 ? value : undefined;
};

export async function probeServer(
  origin: string,
  providers: string[],
  get: Get = httpGet,
): Promise<LocalServer> {
  const base = { url: origin, providers, models: [] as LoadedModel[] };
  const ollama = json(await get(`${origin}/api/ps`));
  if (Array.isArray(ollama?.models))
    return {
      ...base,
      kind: "ollama",
      models: ollama.models.filter(Boolean).map((m: any) => ({
        name: String(m.name ?? m.model),
        context: num(m.context_length),
        quantization: m.details?.quantization_level,
        sizeBytes: num(m.size),
        vramBytes: num(m.size_vram),
      })),
    };
  const studio = json(await get(`${origin}/api/v0/models`));
  if (Array.isArray(studio?.data))
    return {
      ...base,
      kind: "lmstudio",
      models: studio.data
        .filter((m: any) => m?.state === "loaded")
        .map((m: any) => ({
          name: String(m.id),
          context: num(m.loaded_context_length),
          quantization: m.quantization,
        })),
    };
  const props = json(await get(`${origin}/props`));
  if (props?.default_generation_settings) {
    const metrics = (await get(`${origin}/metrics`)) ?? "";
    const path = String(props.model_alias ?? props.model_path ?? "modèle");
    return {
      ...base,
      kind: "llamacpp",
      models: [
        {
          name: path.split(/[\\/]/).pop() as string,
          context: num(props.default_generation_settings.n_ctx),
        },
      ],
      readTps: metric(metrics, "prompt_tokens_seconds"),
      writeTps: metric(metrics, "predicted_tokens_seconds"),
      kvCache: metric(metrics, "kv_cache_usage_ratio"),
    };
  }
  const list = await get(`${origin}/v1/models`);
  return { ...base, kind: list === undefined ? "offline" : "openai" };
}

export function parseGpus(csv: string): Gpu[] {
  return csv
    .split("\n")
    .map((line) => line.split(",").map((part) => part.trim()))
    .filter((parts) => parts.length >= 5 && Number.isFinite(Number(parts[2])))
    .map(([name, used, total, utilization, temperature]) => ({
      name,
      usedMiB: Number(used),
      totalMiB: Number(total),
      utilization: Number.isFinite(Number(utilization)) ? Number(utilization) : undefined,
      temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : undefined,
    }));
}

function gpus(): Promise<Gpu[]> {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      [
        "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu",
        "--format=csv,noheader,nounits",
      ],
      { timeout: 2000 },
      (error, stdout) => resolve(error ? [] : parseGpus(stdout)),
    );
  });
}

export type GpuSample = { vram: number; util?: number; temp?: number };
const MAX_SAMPLES = 600;

/** Reads the GPUs every second while a local model generates, for that request's curves. */
export function gpuSampler(read: () => Promise<Gpu[]> = gpus, intervalMs = 1000) {
  const running = new Map<string, { timer: NodeJS.Timeout; samples: GpuSample[] }>();
  const stop = (key: string): GpuSample[] => {
    const entry = running.get(key);
    if (!entry) return [];
    clearInterval(entry.timer);
    running.delete(key);
    return entry.samples;
  };
  return {
    start(key: string) {
      stop(key);
      const samples: GpuSample[] = [];
      const max = (values: Array<number | undefined>) => {
        const known = values.filter((v) => v !== undefined);
        return known.length ? Math.max(...known) : undefined;
      };
      const timer = setInterval(async () => {
        const list = await read();
        if (list.length && samples.length < MAX_SAMPLES)
          samples.push({
            vram: list.reduce((sum, g) => sum + g.usedMiB, 0),
            util: max(list.map((g) => g.utilization)),
            temp: max(list.map((g) => g.temperature)),
          });
      }, intervalMs);
      timer.unref?.();
      running.set(key, { timer, samples });
    },
    stop,
    clear() {
      for (const key of [...running.keys()]) stop(key);
    },
  };
}

/** `providers` maps each local provider to its base URL. */
export async function probeMachine(providers: Map<string, string>): Promise<Machine> {
  const origins = new Map<string, string[]>();
  for (const [id, url] of providers) {
    const origin = new URL(url).origin;
    origins.set(origin, [...(origins.get(origin) ?? []), id]);
  }
  const port = (url: string) => new URL(url).port;
  for (const url of DEFAULTS)
    if (![...origins.keys()].some((o) => isLoopback(o) && port(o) === port(url)))
      origins.set(url, []);
  const servers = await Promise.all([...origins].map(([url, ids]) => probeServer(url, ids)));
  return {
    // An unconfigured default port that does not answer is not worth a line.
    servers: servers.filter((s) => s.kind !== "offline" || s.providers.length),
    gpus: await gpus(),
  };
}
