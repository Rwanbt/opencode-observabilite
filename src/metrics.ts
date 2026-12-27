/**
 * Speed of a model request, and its running totals per model. "Read" is prompt processing and
 * "write" is generation, both derived from the bus timestamps, so they include the network and,
 * for reading, the server's queue and model loading.
 */

export type Speed = {
  /** Time to first token. */
  ttft?: number;
  /** Prompt tokens read per second, before the first token. */
  read?: number;
  /** Tokens written per second, from the first token to the end of the stream. */
  write?: number;
  readTokens?: number;
  readMs?: number;
  writeTokens?: number;
  writeMs?: number;
};

export type Sample = { at: number; ttft?: number; read?: number; write?: number };

export type ModelStats = {
  providerID: string;
  model: string;
  local?: boolean;
  context?: number;
  requests: number;
  errors: number;
  retries: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  readTokens: number;
  readMs: number;
  writeTokens: number;
  writeMs: number;
  ttftMs: number;
  ttftCount: number;
  /** Fastest generation seen, tokens per second. */
  best: number;
  /** Prompt size of the latest request, to compare with the context window. */
  lastPrompt: number;
  lastAt: number;
  recent: Sample[];
};

export const RECENT = 30;
/** Below these, a rate measures the timing jitter rather than the model. */
const MIN_READ_TOKENS = 1000;
const MIN_WRITE_TOKENS = 16;
const MIN_READ_MS = 50;
const MIN_WRITE_MS = 200;

type Usage = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

export function speedOf(step: {
  start: number;
  firstToken?: number;
  streamEnd?: number;
  tokens?: Usage;
  /** Reasoning was billed but never streamed, so the first token seen is not the first made. */
  hiddenReasoning?: boolean;
}): Speed {
  const { start, firstToken, streamEnd, tokens, hiddenReasoning } = step;
  const speed: Speed = {};
  if (firstToken === undefined || hiddenReasoning) return speed;
  speed.ttft = Math.max(0, firstToken - start);
  if (!tokens) return speed;
  const readTokens = tokens.input + tokens.cacheWrite;
  if (readTokens >= MIN_READ_TOKENS && speed.ttft >= MIN_READ_MS) {
    speed.readTokens = readTokens;
    speed.readMs = speed.ttft;
    speed.read = (readTokens * 1000) / speed.ttft;
  }
  const writeTokens = tokens.output + tokens.reasoning;
  const writeMs = streamEnd === undefined ? 0 : streamEnd - firstToken;
  if (writeTokens >= MIN_WRITE_TOKENS && writeMs >= MIN_WRITE_MS) {
    speed.writeTokens = writeTokens;
    speed.writeMs = writeMs;
    speed.write = (writeTokens * 1000) / writeMs;
  }
  return speed;
}

export function emptyStats(providerID: string, model: string): ModelStats {
  return {
    providerID,
    model,
    requests: 0,
    errors: 0,
    retries: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    readTokens: 0,
    readMs: 0,
    writeTokens: 0,
    writeMs: 0,
    ttftMs: 0,
    ttftCount: 0,
    best: 0,
    lastPrompt: 0,
    lastAt: 0,
    recent: [],
  };
}

export function record(
  stats: ModelStats,
  request: { at: number; speed: Speed; tokens?: Usage; cost: number; error: boolean },
) {
  const { at, speed, tokens, cost, error } = request;
  stats.requests++;
  if (error) stats.errors++;
  stats.cost += cost;
  stats.lastAt = at;
  if (tokens) {
    stats.input += tokens.input;
    stats.output += tokens.output;
    stats.reasoning += tokens.reasoning;
    stats.cacheRead += tokens.cacheRead;
    stats.cacheWrite += tokens.cacheWrite;
    const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
    if (prompt) stats.lastPrompt = prompt;
  }
  stats.readTokens += speed.readTokens ?? 0;
  stats.readMs += speed.readMs ?? 0;
  stats.writeTokens += speed.writeTokens ?? 0;
  stats.writeMs += speed.writeMs ?? 0;
  if (speed.ttft !== undefined) {
    stats.ttftMs += speed.ttft;
    stats.ttftCount++;
    stats.recent.push({ at, ttft: speed.ttft, read: speed.read, write: speed.write });
    if (stats.recent.length > RECENT) stats.recent.shift();
  }
  if (speed.write) stats.best = Math.max(stats.best, speed.write);
}

/** Totals per model across many sessions, most recently used first. */
export function mergeStats(all: Iterable<ModelStats>): ModelStats[] {
  const merged = new Map<string, ModelStats>();
  for (const stats of all) {
    const key = `${stats.providerID}/${stats.model}`;
    const into = merged.get(key);
    if (!into) {
      merged.set(key, { ...stats, recent: [...stats.recent] });
      continue;
    }
    for (const field of [
      "requests",
      "errors",
      "retries",
      "input",
      "output",
      "reasoning",
      "cacheRead",
      "cacheWrite",
      "cost",
      "readTokens",
      "readMs",
      "writeTokens",
      "writeMs",
      "ttftMs",
      "ttftCount",
    ] as const)
      into[field] += stats[field];
    into.best = Math.max(into.best, stats.best);
    if (stats.lastAt >= into.lastAt) {
      into.lastAt = stats.lastAt;
      into.lastPrompt = stats.lastPrompt;
      into.local = stats.local ?? into.local;
      into.context = stats.context ?? into.context;
    }
    into.recent = [...into.recent, ...stats.recent].sort((a, b) => a.at - b.at).slice(-RECENT);
  }
  return [...merged.values()].sort((a, b) => b.lastAt - a.lastAt);
}
