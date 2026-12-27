import { describe, expect, it } from "vitest";
import { redact } from "../src/redact.js";
import { isLocalUrl, probeServer } from "../src/runtime.js";
import { type BusEvent, TrajectoryStore } from "../src/trajectory.js";

const ev = (type: string, created: number, data: object = {}, sessionID = "s"): BusEvent => ({
  type,
  created,
  data: { sessionID, ...data },
});

describe("reliability", () => {
  it("attaches parallel subagents each to their own call", () => {
    const store = new TrajectoryStore();
    for (const id of ["a", "b"]) {
      store.apply(ev("session.tool.input.started", 1, { id, name: "subagent" }));
      store.apply(
        ev("session.tool.called", 1, { id, input: { description: id, prompt: `tache ${id}` } }),
      );
    }
    for (const id of ["b", "a"])
      store.apply(ev("session.created", 2, { parentID: "s", title: id }, `k${id}`));
    const links = store
      .get("s")
      ?.spans.filter((x) => x.kind === "subagent")
      .map((x) => [x.childSessionId, x.parentSpanId]);
    expect(links).toEqual([
      ["kb", "b"],
      ["ka", "a"],
    ]);
    expect(store.get("kb")?.turns[0].prompt).toBe("tache b");
  });

  it("closes a run abandoned by a restart, and resumes a recent one", () => {
    const first = new TrajectoryStore();
    first.apply(ev("session.step.started", 1000, { model: { id: "q" } }));
    const saved = () => structuredClone(first.get("s")!);
    const old = new TrajectoryStore();
    old.load(saved(), 1000 + 7_200_000);
    expect(old.get("s")).toMatchObject({ status: "stopped", spans: [{ status: "stopped" }] });
    const recent = new TrajectoryStore();
    recent.load(saved(), 2000);
    recent.apply(ev("session.step.ended", 3000, { cost: 1 }));
    expect(recent.get("s")?.spans[0].status).toBe("ok");
  });

  it("counts the usage of a compaction", () => {
    const store = new TrajectoryStore();
    store.apply(ev("session.compaction.started", 1));
    store.apply(ev("session.compaction.ended", 2, { cost: 3, tokens: { input: 10, output: 5 } }));
    expect(store.get("s")?.totals).toMatchObject({ cost: 3, tokens: { input: 10, output: 5 } });
  });

  it("gives every change a new version, even within one millisecond", () => {
    const store = new TrajectoryStore();
    store.apply(ev("session.execution.started", 5));
    const version = store.get("s")!.updatedAt;
    store.apply(ev("session.execution.failed", 5));
    expect(store.get("s")!.updatedAt).toBeGreaterThan(version);
    store.apply(ev("session.idle", 6));
    expect(store.get("s")?.status).toBe("error");
  });

  it("sends stream progress apart, without a new version of the trace", () => {
    const store = new TrajectoryStore();
    store.apply(ev("session.step.started", 1, { model: { id: "q" } }));
    const version = store.get("s")!.updatedAt;
    store.apply(ev("session.text.delta", 2, { delta: "abcd" }));
    expect(store.get("s")!.updatedAt).toBe(version);
    expect(store.live("s")).toMatchObject({ liveChars: 4, firstToken: 2 });
  });

  it("masks credentials without masking ordinary code", () => {
    for (const secret of [
      "API_KEY=abc123def456ghi789",
      '"apiKey": "zz99yy88xx77ww66"',
      "Authorization: Bearer abcdefghij1234567890",
      "ghp_abcdefghij1234567890ABCD",
    ])
      expect(redact(secret)).toContain("[masqué]");
    for (const plain of ["tokens: Schema.String", "max_tokens=8192", "const token = readToken()"])
      expect(redact(plain)).toBe(plain);
  });

  it("recognises private networks, and survives a malformed server answer", async () => {
    for (const url of ["http://100.101.2.3:8080", "http://gpu-box:11434", "http://[fd00::1]:80"])
      expect(isLocalUrl(url)).toBe(true);
    const server = await probeServer("http://h", [], async (url) =>
      url.endsWith("/api/ps") ? '{"models":[null]}' : undefined,
    );
    expect(server.models).toEqual([]);
  });
});
