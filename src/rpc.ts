/**
 * The RPC between the trajectory server plugin and the Rune panel. Imports from
 * \`@opencode/*\` stay type-only, so loading this file loads no OpenCode package.
 */
import type { Rpc } from "@opencode/plugin";
import type { Analysis, Summary } from "./analyze.js";
import type { ModelStats } from "./metrics.js";
import type { Machine } from "./runtime.js";
import type { FullDetail, Live, Rating, TraceView } from "./trajectory.js";

export const OBSERVABILITE_RPC_ID = "erwan.opencode-observabilite";

type StandardValueSchema = Extract<Rpc.PortableValueSchema, { "~standard": unknown }>;
type Schema<T> = StandardValueSchema & { "~standard": { types?: { input: T; output: T } } };

function schema<T>(check: (value: unknown) => string | null): Schema<T> {
  return {
    "~standard": {
      version: 1,
      vendor: "opencode-observabilite",
      validate: (value) => {
        const issue = check(value);
        return issue ? { issues: [{ message: issue }] } : { value: value as T };
      },
    },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** An object whose `sessionID` is a string and that passes `rest`. */
const sessionInput = <T>(
  message: string,
  rest: (v: Record<string, unknown>) => boolean = () => true,
) => schema<T>((v) => (isObject(v) && typeof v.sessionID === "string" && rest(v) ? null : message));
const objectOutput = <T>() => schema<T>((v) => (isObject(v) ? null : "output must be an object"));

/** `since` is the updatedAt the client already has; an unchanged trace is not sent again. */
export type TraceInput = { sessionID: string; since?: number };
export type TraceOutput = {
  trace: TraceView | null;
  now: number;
  /** Latest update of the trace or its subagents; pass it back as `since`. */
  version: number;
  unchanged?: boolean;
  live?: Live;
};

export type DetailInput = { sessionID: string; spanId: string };
export type DetailOutput = { detail: FullDetail | null };

/** The models used by one session and its subagents, and what the local machine runs. */
export type ModelsInput = { sessionID: string };
export type ModelsOutput = { models: ModelStats[] };

/** An export is written in three steps: start, one call per page of messages, end. */
export type ExportInput = {
  sessionID: string;
  step: "start" | "messages" | "end";
  path?: string;
  info?: unknown;
  messages?: unknown[];
};
export type ExportOutput = { path: string };
export type MachineOutput = Machine;

export type AnalyzeInput = { sessionID: string };
export type AnalyzeOutput = Analysis;

/** No rating removes the previous one. */
export type RateInput = { sessionID: string; spanId: string; rating?: Rating };
export type RateOutput = { saved: boolean };

export type CompareInput = { sessionID: string; other?: string };
export type CompareOutput = {
  current?: Summary;
  other?: Summary;
  sessions: Array<{ id: string; title?: string; updatedAt: number }>;
};

/** Writes a file in the downloads folder: rated examples, or OpenTelemetry spans. */
export type ConvertInput = { sessionID: string; format: "dataset" | "otlp" };
export type ConvertOutput = { path: string };

/** Health of the server plugin, to tell "not loaded" from "loaded but deaf". */
export type StatsOutput = {
  loadedAt: number;
  events: number;
  recorded: number;
  lastEvent?: { type: string; at: number };
  sessions: number;
  subscription: "open" | "closed" | "failed";
  failures?: number;
  error?: string;
};

export const ObservabiliteRpc = {
  id: OBSERVABILITE_RPC_ID,
  events: {},
  methods: {
    stats: {
      input: schema<Record<string, never>>((v) => (isObject(v) ? null : "input must be an object")),
      output: schema<StatsOutput>((v) => (isObject(v) ? null : "output must be an object")),
    },
    models: {
      input: schema<ModelsInput>((v) =>
        !isObject(v) || typeof v.sessionID !== "string" ? "expected sessionID string" : null,
      ),
      output: schema<ModelsOutput>((v) => (isObject(v) ? null : "output must be an object")),
    },
    export: {
      input: schema<ExportInput>((v) =>
        !isObject(v) ||
        typeof v.sessionID !== "string" ||
        !["start", "messages", "end"].includes(v.step as string)
          ? "expected sessionID and step"
          : null,
      ),
      output: schema<ExportOutput>((v) => (isObject(v) ? null : "output must be an object")),
    },
    machine: {
      input: schema<Record<string, never>>((v) => (isObject(v) ? null : "input must be an object")),
      output: schema<MachineOutput>((v) => (isObject(v) ? null : "output must be an object")),
    },
    detail: {
      input: schema<DetailInput>((v) =>
        !isObject(v) || typeof v.sessionID !== "string" || typeof v.spanId !== "string"
          ? "expected sessionID and spanId strings"
          : null,
      ),
      output: schema<DetailOutput>((v) => (isObject(v) ? null : "output must be an object")),
    },
    analyze: {
      input: sessionInput<AnalyzeInput>("expected sessionID string"),
      output: objectOutput<AnalyzeOutput>(),
    },
    rate: {
      input: sessionInput<RateInput>(
        "expected sessionID, spanId and rating",
        (v) =>
          typeof v.spanId === "string" &&
          [undefined, "good", "bad"].includes(v.rating as string | undefined),
      ),
      output: objectOutput<RateOutput>(),
    },
    compare: {
      input: sessionInput<CompareInput>(
        "expected sessionID string",
        (v) => v.other === undefined || typeof v.other === "string",
      ),
      output: objectOutput<CompareOutput>(),
    },
    convert: {
      input: sessionInput<ConvertInput>("expected sessionID and format", (v) =>
        ["dataset", "otlp"].includes(v.format as string),
      ),
      output: objectOutput<ConvertOutput>(),
    },
    trace: {
      input: schema<TraceInput>((v) =>
        !isObject(v) || typeof v.sessionID !== "string"
          ? "expected sessionID string"
          : v.since !== undefined && typeof v.since !== "number"
            ? "since must be a number"
            : null,
      ),
      output: schema<TraceOutput>((v) => (isObject(v) ? null : "output must be an object")),
    },
  },
} satisfies Rpc.PortableDefinition;
