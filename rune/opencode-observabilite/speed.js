// Model speed and local machine views: what a user of local models watches.
// "Read" is prompt processing, "write" is generation, in tokens per second.
const ui = require("@opencode/ui");

const LINE_MED = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04 });
const SUB = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, tracking: -0.02 });
const MICRO = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, tracking: 0.02 });
const BIG = Object.freeze({ size: 22, weight: "medium", lineHeight: 26, tracking: -0.04 });
const SMALL_BIG = Object.freeze({ size: 15, weight: "medium", lineHeight: 26, tracking: -0.04 });
const CARD = Object.freeze({
  w: "full",
  px: 10,
  py: 8,
  gap: 6,
  radius: 6,
  fill: "surface-1",
  border: "border-weak",
  borderWidth: 0.5,
});
// Rough size of a token, only for the live estimate of a running request.
const CHARS_PER_TOKEN = 4;
const BARS = 24;
const MIN_FRAGMENTS = 4;

/** A nickname for a generation speed, so a number means something at a glance. */
const LEVELS = [
  { min: 0, name: "Tortue", hint: "moins de 10 tok/s : plus lent que la lecture" },
  { min: 10, name: "Marcheur", hint: "10 à 30 tok/s : au rythme de la lecture" },
  { min: 30, name: "Vélo", hint: "30 à 80 tok/s : confortable" },
  { min: 80, name: "Voiture", hint: "80 à 200 tok/s : rapide" },
  { min: 200, name: "Fusée", hint: "200 tok/s et plus" },
];
const level = (tps) => LEVELS.findLast((l) => tps >= l.min) || LEVELS[0];

const rate = (v) =>
  !Number.isFinite(v)
    ? "—"
    : v < 10
      ? v.toFixed(1)
      : v < 1000
        ? String(Math.round(v))
        : `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)} k`;
const tps = (v) => (Number.isFinite(v) ? `${rate(v)} tok/s` : "—");
const gib = (bytes) => `${(bytes / 2 ** 30).toFixed(1)} Go`;
const share = (part, whole) => (whole > 0 ? Math.min(1, Math.max(0, part / whole)) : 0);
const percent = (r) => `${Math.round(r * 100)} %`;

const label = (text, props) =>
  ui.text(text, { ...MICRO, color: "text-faint", noWrap: true, ...props });
const cell = (text, props) =>
  ui.text(text, { ...MICRO, color: "text-faint", truncate: true, shrink: true, minW: 0, ...props });

function gauge(key, ratio, width, fill, help) {
  return ui.row(
    { key, w: width, h: 4, radius: 1.5, fill: "surface-3", shrink: false, help, label: help },
    [ui.box({ w: Math.round(width * ratio), h: 4, radius: 1.5, fill, shrink: false })],
  );
}

function sparkline(key, values, width, help, fill) {
  const shown = values.filter(Number.isFinite).slice(-BARS);
  if (shown.length < 2) return false;
  const top = Math.max(...shown);
  const w = Math.max(2, Math.min(8, Math.floor(width / BARS) - 1));
  return ui.row(
    { key, w: width, h: 24, gap: 1, align: "end", shrink: false, help, label: help },
    shown.map((v) =>
      ui.box({
        w,
        h: Math.max(2, Math.round((v / top) * 24)),
        radius: 1,
        fill,
        shrink: false,
      }),
    ),
  );
}

function figure(key, title, value, note, help, width) {
  return ui.col(
    { key, w: width, gap: 1, shrink: false, help, label: `${title} : ${value}. ${note}` },
    [
      cell(title, { color: "text-muted", w: width }),
      ui.text(value, {
        ...(width < value.length * 13 ? SMALL_BIG : BIG),
        tabular: true,
        color: "text-chrome",
        truncate: true,
        w: width,
      }),
      cell(note, { w: width, color: "text-muted" }),
    ],
  );
}

const READ_HELP =
  "Lecture : tokens du prompt non mis en cache, divisés par l’attente du premier token. Comprend le réseau, la file d’attente et le chargement du modèle.";
const WRITE_HELP =
  "Écriture : tokens générés (réflexion comprise), du premier token à la fin du flux.";

/** The session's latest request: live while it runs, measured once it ends. */
function speedCard(trace, now, width, fill, extra) {
  const steps = trace.spans.filter((s) => s.kind === "step");
  const running = steps.findLast((s) => s.status === "running");
  const step = running || steps.findLast((s) => s.speed);
  if (!step) return false;
  // Only the same model's figures may stand in for the running request.
  const same = steps.filter((s) => s.name === step.name && s.providerID === step.providerID);
  const previous = same.findLast((s) => s.speed);
  const inner = width - 22;
  const third = Math.floor((inner - 12) / 3);
  const stats = Object.values(trace.models || {}).find(
    (m) => m.model === step.name && m.providerID === (step.providerID ?? "?"),
  );
  let estimated = false;
  let write = step.speed?.write;
  let writeNote = write ? level(write).name : "pas mesurée";
  let ttft = step.speed?.ttft;
  let ttftNote = ttft === undefined ? "pas mesuré" : "dernière requête";
  // A mostly cached prompt leaves too little to read for a rate: the last real one stays.
  let read = step.speed?.read;
  let readNote = step.local === false ? "avec réseau" : "dernière requête";
  if (!read) {
    read = same.findLast((s) => s.speed?.read)?.speed.read;
    readNote = read ? "mesure précédente" : "prompt en cache";
  }
  if (running) {
    const first = running.firstToken;
    // Until this request can be measured, the previous one stays on screen.
    write = previous?.speed?.write;
    if (first === undefined) {
      ttft = now - running.start;
      ttftNote = "en attente…";
      writeNote = write ? "précédente" : "en attente";
    } else {
      ttft = first - running.start;
      ttftNote = "en cours";
      const elapsed = (now - first) / 1000;
      const tokens = (running.liveChars || 0) / CHARS_PER_TOKEN;
      const streaming = (running.liveFragments || 0) >= MIN_FRAGMENTS;
      const live = streaming && elapsed >= 0.5 && tokens >= 8 ? tokens / elapsed : undefined;
      write = live ?? write;
      writeNote = live ? "en direct, estimé" : write ? "précédente" : "en cours";
      estimated = live !== undefined;
    }
  }
  const prompt = stats?.lastPrompt || 0;
  const context = step.context;
  const used = share(prompt, context);
  return ui.col({ key: "speed", ...CARD }, [
    ui.row({ w: "full", align: "center", gap: 6 }, [
      cell(step.name, { ...SUB, color: "text-chrome", grow: 1 }),
      label(step.local === true ? "Local" : step.local === false ? "Cloud" : "", {
        color: "text-muted",
      }),
    ]),
    ui.row({ w: "full", gap: 6 }, [
      figure(
        "speed-write",
        "Écriture",
        write ? `${estimated ? "≈ " : ""}${rate(write)}` : "—",
        write ? `tok/s · ${writeNote}` : writeNote,
        write ? `${WRITE_HELP} ${level(write).hint}.` : WRITE_HELP,
        third,
      ),
      figure(
        "speed-read",
        "Lecture",
        rate(read),
        read ? `tok/s · ${readNote}` : readNote,
        READ_HELP,
        third,
      ),
      figure(
        "speed-ttft",
        "1er token",
        ttft === undefined ? "—" : seconds(ttft),
        ttftNote,
        "Attente avant le premier token de la réponse",
        third,
      ),
    ]),
    context > 0 &&
      prompt > 0 &&
      ui.row({ w: "full", gap: 8, align: "center" }, [
        label("Contexte", { color: "text-muted" }),
        gauge(
          "speed-context",
          used,
          Math.max(40, inner - 190),
          used > 0.85 ? "status-danger" : used > 0.65 ? "status-warning" : "status-success",
          `Dernier prompt : ${prompt} tokens sur ${context} (${percent(used)})`,
        ),
        cell(`${percent(used)} de ${Math.round(context / 1000)} k`, {
          tabular: true,
          color: "text-muted",
          grow: 1,
        }),
      ]),
    (stats?.recent || []).filter((r) => r.write).length > 1 &&
      label("Écriture des dernières requêtes"),
    sparkline(
      "speed-history",
      (stats?.recent || []).map((r) => r.write),
      inner,
      "Vitesse d’écriture des dernières requêtes de cette session",
      fill,
    ),
    extra,
  ]);
}

const seconds = (value) =>
  value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} s`;

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return !sorted.length
    ? undefined
    : sorted.length % 2
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Averages hide the bad requests: the middle and the worst of the recent ones. */
function spread(m, width) {
  const known = (field) => m.recent.map((r) => r[field]).filter(Number.isFinite);
  const lines = [
    ["Écriture", "write", tps, Math.min, "plus lente"],
    ["Lecture", "read", tps, Math.min, "plus lente"],
    ["1er token", "ttft", seconds, Math.max, "plus long"],
  ]
    .filter(([, field]) => known(field).length)
    .map(
      ([name, field, format, worst, word]) =>
        `${name} : médiane ${format(median(known(field)))}, ${word} ${format(worst(...known(field)))}`,
    );
  return ui.text([...lines, `sur les ${m.recent.length} dernières requêtes`].join("\n"), {
    ...MICRO,
    tabular: true,
    color: "text-muted",
    w: width,
    wrap: true,
  });
}

function modelCard(m, best, width, count, money, fill, open, onToggle) {
  const inner = width - 22;
  const third = Math.floor((inner - 12) / 3);
  const write = m.writeMs ? (m.writeTokens * 1000) / m.writeMs : undefined;
  const read = m.readMs ? (m.readTokens * 1000) / m.readMs : undefined;
  const ttft = m.ttftCount ? m.ttftMs / m.ttftCount : undefined;
  const prompts = m.input + m.cacheRead + m.cacheWrite;
  const key = `model-${m.providerID}/${m.model}`;
  return ui.col({ key, ...CARD }, [
    ui.row({ w: "full", align: "center", gap: 6 }, [
      cell(m.model, {
        ...LINE_MED,
        color: "text-chrome",
        grow: 1,
        help: `${m.providerID}/${m.model}`,
      }),
      label(m.local === true ? "Local" : m.local === false ? "Cloud" : "Inconnu"),
    ]),
    cell(m.providerID, { w: inner }),
    ui.row({ w: "full", gap: 6 }, [
      figure(
        `${key}-write`,
        "Écriture",
        rate(write),
        write ? `tok/s · ${level(write).name}` : "tok/s",
        WRITE_HELP,
        third,
      ),
      figure(`${key}-read`, "Lecture", rate(read), "tok/s", READ_HELP, third),
      figure(
        `${key}-ttft`,
        "1er token",
        ttft === undefined ? "—" : seconds(ttft),
        "en moyenne",
        "Attente moyenne avant le premier token",
        third,
      ),
    ]),
    write &&
      gauge(
        `${key}-bar`,
        share(write, best),
        inner,
        fill,
        `Écriture moyenne comparée au modèle le plus rapide : ${percent(share(write, best))}`,
      ),
    sparkline(
      `${key}-history`,
      m.recent.map((r) => r.write),
      inner,
      "Vitesse d’écriture des dernières requêtes",
      fill,
    ),
    cell(
      [
        `${m.requests} requête${m.requests > 1 ? "s" : ""}`,
        m.best > 0 && `record ${tps(m.best)}`,
        m.errors > 0 && `${m.errors} erreur${m.errors > 1 ? "s" : ""}`,
        m.retries > 0 &&
          `${m.retries} nouveau${m.retries > 1 ? "x" : ""} essai${m.retries > 1 ? "s" : ""}`,
      ]
        .filter(Boolean)
        .join(" · "),
      { w: inner, tabular: true, color: "text-muted" },
    ),
    ui.text(
      [
        `${count(prompts)} lus`,
        prompts > 0 && `${percent(share(m.cacheRead, prompts))} en cache`,
        `${count(m.output + m.reasoning)} générés`,
        m.cost > 0 && money(m.cost),
      ]
        .filter(Boolean)
        .join(" · "),
      { ...MICRO, tabular: true, color: "text-faint", w: inner, wrap: true },
    ),
    m.recent.length > 1 &&
      ui.row(
        {
          key: `${key}-more`,
          role: "button",
          focusable: true,
          w: inner,
          h: 24,
          align: "center",
          radius: 3,
          cursor: "pointer",
          hover: "surface-hover",
          label: open ? "Masquer le détail des vitesses" : "Médianes et pires cas",
          onPress: onToggle,
        },
        [label(open ? "Masquer le détail" : "Médianes et pires cas", { color: "text-muted" })],
      ),
    open && m.recent.length > 1 && spread(m, inner),
  ]);
}

const KINDS = {
  ollama: "Ollama",
  lmstudio: "LM Studio",
  llamacpp: "llama.cpp",
  openai: "Serveur compatible OpenAI",
  offline: "Serveur",
};

function machineCard(machine, width, failed) {
  const inner = width - 22;
  if (!machine)
    return ui.col({ key: "machine", ...CARD }, [
      label(failed ? "Machine indisponible" : "Lecture de la machine…"),
    ]);
  const rows = [ui.text("Ma machine", { ...LINE_MED, color: "text-chrome" })];
  for (const [i, gpu] of machine.gpus.entries()) {
    const used = share(gpu.usedMiB, gpu.totalMiB);
    const text = [
      `VRAM ${(gpu.usedMiB / 1024).toFixed(1)} / ${(gpu.totalMiB / 1024).toFixed(1)} Go`,
      gpu.utilization !== undefined && `GPU ${gpu.utilization} %`,
      gpu.temperature !== undefined && `${gpu.temperature} °C`,
    ]
      .filter(Boolean)
      .join(" · ");
    rows.push(
      cell(gpu.name, { w: inner, color: "text-muted" }),
      gauge(
        `gpu-${i}`,
        used,
        inner,
        used > 0.92 ? "status-danger" : used > 0.75 ? "status-warning" : "status-success",
        `${gpu.name} : ${text}`,
      ),
      cell(text, { w: inner, tabular: true }),
    );
  }
  if (!machine.gpus.length) rows.push(cell("Aucun GPU NVIDIA détecté", { w: inner }));
  for (const server of machine.servers) {
    const host = server.url.replace(/^https?:\/\//, "");
    rows.push(
      ui.row({ key: `server-${host}`, w: inner, gap: 6, align: "center" }, [
        cell(`${KINDS[server.kind]} · ${host}`, {
          ...SUB,
          color: server.kind === "offline" ? "status-warning" : "text-muted",
          grow: 1,
        }),
        label(server.kind === "offline" ? "éteint" : "en ligne"),
      ]),
    );
    for (const m of server.models) {
      const facts = [
        m.quantization,
        m.context && `contexte ${Math.round(m.context / 1000)} k`,
        m.sizeBytes && gib(m.sizeBytes),
        m.sizeBytes &&
          (m.vramBytes >= m.sizeBytes
            ? "tout sur GPU"
            : `${percent(share(m.vramBytes || 0, m.sizeBytes))} sur GPU, le reste en RAM`),
      ]
        .filter(Boolean)
        .join(" · ");
      rows.push(cell(m.name, { w: inner, color: "text-muted" }));
      if (facts) rows.push(ui.text(facts, { ...MICRO, color: "text-faint", w: inner, wrap: true }));
    }
    if (server.kind === "ollama" && !server.models.length)
      rows.push(cell("Aucun modèle chargé", { w: inner }));
    if (server.kvCache !== undefined)
      rows.push(cell(`Cache KV utilisé à ${percent(server.kvCache)}`, { w: inner, tabular: true }));
    if (server.writeTps || server.readTps)
      rows.push(
        cell(
          `Mesuré par le serveur : écriture ${tps(server.writeTps)}, lecture ${tps(server.readTps)}`,
          {
            w: inner,
            tabular: true,
          },
        ),
      );
  }
  return ui.col({ key: "machine", ...CARD }, rows);
}

module.exports = { speedCard, modelCard, machineCard, sparkline, rate, tps };
