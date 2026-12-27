/**
 * What a harness engineer asks of a session, computed from its journal: what fills the context,
 * how each tool behaves, how each request ended, and what deserves attention.
 */
import type { Trace } from "./trajectory.js";

export type Entry = {
  type: string;
  created: number;
  id?: string;
  data: Record<string, any>;
};

export type Alert = { level: "bad" | "warn"; title: string; detail: string };
export type Part = { id: string; label: string; tokens: number };
export type ToolStats = {
  name: string;
  /** Run from inside another tool, such as a script: no duration of its own. */
  inner: boolean;
  calls: number;
  failures: number;
  medianMs?: number;
  maxMs?: number;
  /** Estimated tokens its results added to the context. */
  tokens: number;
};
export type RequestRow = {
  id: string;
  n: number;
  at: number;
  model: string;
  providerID?: string;
  local?: boolean;
  agent?: string;
  variant?: string;
  ttft?: number;
  write?: number;
  read?: number;
  prompt: number;
  output: number;
  /** Share of the prompt served from the cache. */
  cached: number;
  finish?: string;
  /** The answer stopped at the token limit. */
  cut: boolean;
  cacheLost?: string;
  options?: Record<string, unknown>;
  environment?: string[];
  /** GPU readings taken while a local model was generating. */
  gpu?: Array<{ vram: number; util?: number; temp?: number }>;
};
export type Analysis = {
  alerts: Alert[];
  context: {
    prompt: number;
    limit?: number;
    parts: Part[];
    system: Part[];
    tools: Part[];
  } | null;
  tools: ToolStats[];
  requests: RequestRow[];
  ratings: { good: number; bad: number };
  /** False for sessions older than the journal: only new activity is analysed. */
  recorded: boolean;
};

/** A rough count, good enough to compare parts with each other. */
const estimate = (value: unknown) =>
  value === undefined
    ? 0
    : Math.ceil((typeof value === "string" ? value : JSON.stringify(value)).length / 4);

export function median(values: number[]): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const LOOP_WINDOW = 8;
const percent = (part: number, whole: number) => Math.round((part / whole) * 100);
const plural = (n: number, word: string) => `${n} ${word}${n > 1 ? "s" : ""}`;

type Call = {
  name: string;
  input: string;
  start: number;
  end?: number;
  failed: boolean;
  tokens: number;
  inner: boolean;
};

function calls(entries: Entry[]): Call[] {
  const out: Call[] = [];
  const names = new Map<string, string>();
  const open = new Map<string, Call>();
  for (const { type, data, created } of entries) {
    if (type === "session.tool.input.started") names.set(data.id, data.name);
    else if (type === "session.tool.called") {
      const call: Call = {
        name: names.get(data.id) ?? "outil",
        input: JSON.stringify(data.input) ?? "",
        start: created,
        failed: false,
        tokens: 0,
        inner: false,
      };
      open.set(data.id, call);
      out.push(call);
    } else if (type === "session.tool.success" || type === "session.tool.failed") {
      const call = open.get(data.id);
      if (!call) continue;
      call.end = created;
      call.failed = type === "session.tool.failed" || !!data.metadata?.error;
      call.tokens = estimate(data.content ?? data.error);
      for (const inner of data.metadata?.toolCalls ?? [])
        out.push({
          name: String(inner?.tool ?? "outil"),
          input: JSON.stringify(inner?.input) ?? "",
          start: call.start,
          failed: inner?.status === "error",
          tokens: 0,
          inner: true,
        });
    }
  }
  return out;
}

function toolStats(all: Call[]): ToolStats[] {
  const groups = new Map<string, Call[]>();
  for (const call of all) {
    const key = `${call.inner}/${call.name}`;
    const group = groups.get(key);
    if (group) group.push(call);
    else groups.set(key, [call]);
  }
  return [...groups.values()]
    .map((group) => {
      const times = group.flatMap((c) => (c.end === undefined ? [] : [c.end - c.start]));
      return {
        name: group[0].name,
        inner: group[0].inner,
        calls: group.length,
        failures: group.filter((c) => c.failed).length,
        medianMs: median(times),
        maxMs: times.length ? Math.max(...times) : undefined,
        tokens: group.reduce((sum, c) => sum + c.tokens, 0),
      };
    })
    .sort((a, b) => Number(a.inner) - Number(b.inner) || b.calls - a.calls);
}

function environmentLines(data: Record<string, any>): string[] {
  const lines: string[] = [];
  for (const server of data.servers ?? []) {
    lines.push(
      [
        server.kind,
        server.url?.replace(/^https?:\/\//, ""),
        server.kvCache !== undefined && `cache KV ${Math.round(server.kvCache * 100)} %`,
      ]
        .filter(Boolean)
        .join(" · "),
    );
    for (const m of server.models ?? [])
      lines.push(
        [m.name, m.quantization, m.context && `contexte ${m.context}`].filter(Boolean).join(" · "),
      );
  }
  for (const gpu of data.gpus ?? [])
    lines.push(`${gpu.name} · ${gpu.usedMiB} / ${gpu.totalMiB} Mio`);
  return lines;
}

function requests(entries: Entry[]): RequestRow[] {
  const rows: RequestRow[] = [];
  const started = new Map<string, Record<string, any>>();
  const finished = new Map<string, string>();
  const environment = new Map<string, Record<string, any>>();
  let options: Record<string, unknown> | undefined;
  let changed: string[] = [];
  let last: RequestRow | undefined;
  for (const { type, data } of entries) {
    if (type === "session.step.started") started.set(data.assistantMessageID, data);
    else if (type === "session.step.ended")
      finished.set(data.assistantMessageID, data.rawFinish ?? data.finish);
    else if (type === "observability.environment") environment.set(data.assistantMessageID, data);
    else if (type === "request.context") {
      options = data.options;
      // The first record holds everything: it changes nothing.
      if (last) {
        if (data.system !== undefined) changed.push("prompt système modifié");
        if (data.tools !== undefined) changed.push("outils modifiés");
      }
    } else if (type === "observability.request") {
      const t = data.tokens ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
      const prompt = t.input + t.cacheRead + t.cacheWrite;
      const step = started.get(data.assistantMessageID);
      const finish = finished.get(data.assistantMessageID) ?? data.error;
      const row: RequestRow = {
        id: String(data.assistantMessageID),
        n: rows.length + 1,
        at: data.start,
        model: data.model,
        providerID: data.providerID,
        local: data.local,
        agent: step?.agent,
        variant: step?.model?.variant,
        ttft: data.speed?.ttft,
        write: data.speed?.write,
        read: data.speed?.read,
        prompt,
        output: t.output + t.reasoning,
        cached: prompt ? t.cacheRead / prompt : 0,
        finish,
        cut: /^(length|max_tokens|model_length)$/i.test(String(finish)),
        options,
      };
      // A prompt that was mostly cached and suddenly is not: something ahead of it moved.
      if (last && last.model === row.model && last.cached >= 0.5 && row.cached < 0.2 && prompt)
        row.cacheLost = changed.join(", ") || "début de conversation modifié ou cache expiré";
      changed = [];
      rows.push(row);
      last = row;
    }
  }
  // The machine is read once the request has ended, so its record comes after the row's.
  for (const row of rows) {
    const data = environment.get(row.id);
    if (!data) continue;
    row.environment = environmentLines(data);
    if (data.samples?.length) row.gpu = data.samples;
  }
  return rows;
}

function context(entries: Entry[], rows: RequestRow[], limit?: number): Analysis["context"] {
  const latest = rows.at(-1);
  if (!latest?.prompt) return null;
  let system: Array<{ text?: string }> = [];
  let tools: Record<string, unknown> = {};
  let results = 0;
  for (const { type, data } of entries) {
    if (type === "request.context") {
      system = data.system ?? system;
      tools = data.tools ?? tools;
    } else if (type === "session.compaction.ended") results = 0;
    else if (type === "session.tool.success" || type === "session.tool.failed")
      results += estimate(data.content ?? data.error);
  }
  const systemParts = system.map((part, i) => ({
    id: `system-${i}`,
    label: (part.text ?? "").trim().split("\n")[0].slice(0, 60) || `Partie ${i + 1}`,
    tokens: estimate(part.text ?? part),
  }));
  const toolParts = Object.entries(tools)
    .map(([name, definition]) => ({ id: name, label: name, tokens: estimate(definition) }))
    .sort((a, b) => b.tokens - a.tokens);
  const sum = (parts: Part[]) => parts.reduce((total, p) => total + p.tokens, 0);
  let fixed = [sum(systemParts), sum(toolParts), results];
  // Estimates may overshoot the measured total: keep their proportions within it.
  const estimated = fixed.reduce((a, b) => a + b, 0);
  if (estimated > latest.prompt)
    fixed = fixed.map((v) => Math.floor((v * latest.prompt) / estimated));
  const rest = latest.prompt - fixed.reduce((a, b) => a + b, 0);
  return {
    prompt: latest.prompt,
    limit,
    parts: [
      { id: "system", label: "Prompt système", tokens: fixed[0] },
      { id: "tools", label: "Définitions d’outils", tokens: fixed[1] },
      { id: "results", label: "Résultats d’outils", tokens: fixed[2] },
      { id: "messages", label: "Messages et réponses", tokens: rest },
    ],
    system: systemParts.sort((a, b) => b.tokens - a.tokens),
    tools: toolParts,
  };
}

function alerts(a: Omit<Analysis, "alerts">, all: Call[], offloaded: boolean): Alert[] {
  const out: Alert[] = [];
  const cut = a.requests.filter((r) => r.cut).length;
  if (cut)
    out.push({
      level: "bad",
      title: `${plural(cut, "réponse")} coupée${cut > 1 ? "s" : ""}`,
      detail: "La limite de tokens a été atteinte : augmentez la sortie maximale.",
    });
  // Inner calls only record part of their input (a path, not what was written), and reading a
  // file again much later is normal: a loop is the same whole call, several times close together.
  const direct = all.filter((c) => !c.inner);
  const keys = direct.map((c) => `${c.name}\n${c.input}`);
  let loop: { name: string; n: number } | undefined;
  keys.forEach((key, i) => {
    const n = keys.slice(Math.max(0, i - LOOP_WINDOW + 1), i + 1).filter((k) => k === key).length;
    if (n >= 3 && n > (loop?.n ?? 0)) loop = { name: direct[i].name, n };
  });
  if (loop)
    out.push({
      level: "warn",
      title: "Appel répété : boucle possible",
      detail: `${loop.name} a été lancé ${loop.n} fois de suite ou presque avec la même entrée.`,
    });
  let streak = 0;
  let worst = 0;
  for (const call of direct) {
    streak = call.failed ? streak + 1 : 0;
    worst = Math.max(worst, streak);
  }
  if (worst >= 3)
    out.push({
      level: "bad",
      title: "Erreurs en série",
      detail: `${worst} appels d’outils ont échoué à la suite.`,
    });
  for (const tool of a.tools)
    if (tool.calls >= 3 && tool.failures / tool.calls >= 0.3)
      out.push({
        level: "warn",
        title: `${tool.name} échoue souvent`,
        detail: `${tool.failures} échecs sur ${tool.calls} appels.`,
      });
  const lost = a.requests.filter((r) => r.cacheLost);
  if (lost.length)
    out.push({
      level: "warn",
      title: `Cache perdu ${lost.length} fois`,
      detail: `Requête #${lost.at(-1)!.n} : ${lost.at(-1)!.cacheLost}.`,
    });
  const c = a.context;
  if (c?.limit && c.prompt / c.limit > 0.85)
    out.push({
      level: "bad",
      title: "Contexte presque plein",
      detail: `${percent(c.prompt, c.limit)} % de la fenêtre : une compaction approche.`,
    });
  if (c && c.prompt > 20_000) {
    const fixed = c.parts[0].tokens + c.parts[1].tokens;
    if (fixed / c.prompt > 0.5)
      out.push({
        level: "warn",
        title: "Harnais lourd",
        detail: `Le prompt système et les outils font ${percent(fixed, c.prompt)} % de chaque requête.`,
      });
  }
  if (offloaded)
    out.push({
      level: "warn",
      title: "Modèle en partie en RAM",
      detail: "Il ne tient pas entièrement sur le GPU : la génération est plus lente.",
    });
  return out;
}

/** `subagents` are the journals of the session's subagents: their tool calls count too. */
export function analyze(
  entries: Entry[],
  trace: Trace | undefined,
  subagents: Entry[][] = [],
): Analysis {
  const all = [entries, ...subagents].flatMap(calls);
  const rows = requests(entries);
  const limit = [...(trace?.spans ?? [])].reverse().find((s) => s.context)?.context;
  const ratings = new Map<string, string>();
  let offloaded = false;
  for (const { type, data } of entries) {
    if (type === "observability.rating") ratings.set(data.spanId, data.rating);
    if (type === "observability.environment")
      offloaded = (data.servers ?? []).some((s: any) =>
        (s.models ?? []).some((m: any) => m.sizeBytes && m.vramBytes < m.sizeBytes),
      );
  }
  const values = [...ratings.values()];
  const result = {
    context: context(entries, rows, limit),
    tools: toolStats(all),
    requests: rows,
    ratings: {
      good: values.filter((v) => v === "good").length,
      bad: values.filter((v) => v === "bad").length,
    },
    recorded: entries.length > 0,
  };
  return { alerts: alerts(result, all, offloaded), ...result, requests: rows.slice(-30) };
}

export type Summary = {
  sessionID: string;
  title?: string;
  models: string[];
  duration: number;
  requests: number;
  tools: number;
  errors: number;
  tokensIn: number;
  tokensOut: number;
  cost: number;
  write?: number;
  ttft?: number;
};

/** The figures two runs are compared on. */
export function summarize(trace: Trace): Summary {
  const stats = Object.values(trace.models ?? {});
  const recent = stats.flatMap((m) => m.recent);
  const t = trace.totals.tokens;
  // Time the agent worked, not the pauses between the user's messages.
  const duration = trace.turns.reduce(
    (sum, turn) => sum + Math.max(0, (turn.end ?? trace.updatedAt) - turn.start),
    0,
  );
  return {
    sessionID: trace.sessionId,
    title: trace.title,
    models: [...new Set(stats.map((m) => m.model).concat(trace.model ?? []))],
    duration,
    requests: trace.totals.steps,
    tools: trace.totals.tools,
    errors: trace.totals.errors,
    tokensIn: t.input + t.cacheRead + t.cacheWrite,
    tokensOut: t.output + t.reasoning,
    cost: trace.totals.cost,
    write: median(recent.flatMap((r) => (r.write ? [r.write] : []))),
    ttft: median(recent.flatMap((r) => (r.ttft === undefined ? [] : [r.ttft]))),
  };
}
