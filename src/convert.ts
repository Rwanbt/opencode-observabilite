/**
 * Other shapes for the journal: rated answers as a JSONL chat dataset, and OpenTelemetry spans
 * (OTLP/JSON, GenAI conventions). Both are files; nothing is ever sent over the network.
 */
import { createHash } from "node:crypto";
import type { Entry } from "./analyze.js";

/** One line per rated answer: the conversation up to it, in the chat format fine-tuning expects. */
export function dataset(entries: Entry[]): string[] {
  const ratings = new Map<string, string>();
  for (const { type, data } of entries)
    if (type === "observability.rating") ratings.set(data.spanId, data.rating);
  const messages: Array<Record<string, unknown>> = [];
  const names = new Map<string, string>();
  const lines: string[] = [];
  let system = "";
  let model: string | undefined;
  const result = (data: Record<string, any>, value: unknown) =>
    messages.push({
      role: "tool",
      tool_call_id: data.id,
      content: typeof value === "string" ? value : JSON.stringify(value),
    });
  for (const { type, data } of entries) {
    if (type === "request.context" && data.system)
      system = data.system.map((p: { text?: string }) => p.text ?? "").join("\n\n");
    else if (type === "session.step.started") model = data.model?.id;
    else if (type === "prompt") messages.push({ role: "user", content: data.text });
    else if (type === "session.tool.input.started") names.set(data.id, data.name);
    else if (type === "session.tool.called") {
      const call = {
        id: data.id,
        type: "function",
        function: { name: names.get(data.id), arguments: JSON.stringify(data.input) },
      };
      // Calls made at once belong to one message.
      const last = messages.at(-1) as { tool_calls?: object[] } | undefined;
      if (last?.tool_calls) last.tool_calls.push(call);
      else messages.push({ role: "assistant", content: null, tool_calls: [call] });
    } else if (type === "session.tool.success") result(data, data.content);
    else if (type === "session.tool.failed") result(data, data.error);
    else if (type === "session.text.ended") {
      messages.push({ role: "assistant", content: data.text });
      const rating = ratings.get(`text:${data.assistantMessageID}:${data.ordinal}`);
      if (rating)
        lines.push(
          JSON.stringify({
            messages: [...(system ? [{ role: "system", content: system }] : []), ...messages],
            rating,
            model,
          }),
        );
    }
  }
  return lines;
}

const hex = (value: string, bytes: number) =>
  createHash("sha256")
    .update(value)
    .digest("hex")
    .slice(0, bytes * 2);
const nano = (ms: number) => `${Math.round(ms)}000000`;
const attributes = (record: Record<string, unknown>) =>
  Object.entries(record)
    .filter(([, v]) => v !== undefined)
    .map(([key, v]) => ({
      key,
      value:
        typeof v === "number"
          ? Number.isInteger(v)
            ? { intValue: String(v) }
            : { doubleValue: v }
          : Array.isArray(v)
            ? { arrayValue: { values: v.map((x) => ({ stringValue: String(x) })) } }
            : { stringValue: String(v) },
    }));

/** Metadata only: no prompt or tool content leaves in this format. */
export function otlp(sessions: Array<{ sessionID: string; entries: Entry[] }>) {
  const root = sessions[0]?.sessionID ?? "session";
  const traceId = hex(root, 16);
  const spans: object[] = [];
  for (const { sessionID, entries } of sessions) {
    const parent = hex(sessionID, 8);
    const names = new Map<string, string>();
    const calls = new Map<string, number>();
    const finish = new Map<string, string>();
    const span = (
      id: string,
      name: string,
      start: number,
      end: number,
      attrs: Record<string, unknown>,
      failed = false,
    ) =>
      spans.push({
        traceId,
        spanId: hex(`${sessionID}/${id}`, 8),
        parentSpanId: parent,
        name,
        kind: 3,
        startTimeUnixNano: nano(start),
        endTimeUnixNano: nano(end),
        attributes: attributes(attrs),
        status: { code: failed ? 2 : 1 },
      });
    for (const { type, data, created } of entries) {
      if (type === "session.tool.input.started") names.set(data.id, data.name);
      else if (type === "session.tool.called") calls.set(data.id, created);
      else if (type === "session.tool.success" || type === "session.tool.failed") {
        const tool = names.get(data.id) ?? "outil";
        span(
          data.id,
          `execute_tool ${tool}`,
          calls.get(data.id) ?? created,
          created,
          {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": tool,
            "gen_ai.tool.call.id": data.id,
          },
          type === "session.tool.failed",
        );
      } else if (type === "session.step.ended")
        finish.set(data.assistantMessageID, data.rawFinish ?? data.finish);
      else if (type === "observability.request")
        span(data.assistantMessageID, `chat ${data.model}`, data.start, data.end ?? created, {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": data.providerID,
          "gen_ai.request.model": data.model,
          "gen_ai.usage.input_tokens": data.tokens
            ? data.tokens.input + data.tokens.cacheRead + data.tokens.cacheWrite
            : undefined,
          "gen_ai.usage.output_tokens": data.tokens
            ? data.tokens.output + data.tokens.reasoning
            : undefined,
          "gen_ai.response.finish_reasons": finish.has(data.assistantMessageID)
            ? [finish.get(data.assistantMessageID)]
            : undefined,
          "gen_ai.server.time_to_first_token":
            data.speed?.ttft === undefined ? undefined : data.speed.ttft / 1000,
        });
    }
    if (entries.length)
      spans.push({
        traceId,
        spanId: parent,
        ...(sessionID === root ? {} : { parentSpanId: hex(root, 8) }),
        name: "invoke_agent",
        kind: 1,
        startTimeUnixNano: nano(entries[0].created),
        endTimeUnixNano: nano(entries.at(-1)!.created),
        attributes: attributes({
          "gen_ai.operation.name": "invoke_agent",
          "gen_ai.conversation.id": sessionID,
        }),
        status: { code: 1 },
      });
  }
  return {
    resourceSpans: [
      {
        resource: { attributes: attributes({ "service.name": "opencode" }) },
        scopeSpans: [{ scope: { name: "opencode-observabilite" }, spans }],
      },
    ],
  };
}
