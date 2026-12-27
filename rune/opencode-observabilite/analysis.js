// The "Analyse" page: what deserves attention in plain words first, then sections that stay
// closed until asked for, so a newcomer sees a verdict and an expert can dig.
const ui = require("@opencode/ui");

const speed = require("./speed");

const LINE_MED = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04 });
const SUB = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, tracking: -0.02 });
const MICRO = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, tracking: 0.02 });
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
const PARTS = { system: "cm_catalog", tools: "mcp", results: "files", messages: "chat" };
const LISTED = 10;
const FINISH = {
  stop: "fin normale",
  end_turn: "fin normale",
  stop_sequence: "fin normale",
  "tool-calls": "appel d’outil",
  tool_calls: "appel d’outil",
  tool_use: "appel d’outil",
  length: "coupée : limite de tokens",
  max_tokens: "coupée : limite de tokens",
  model_length: "coupée : limite de tokens",
  "content-filter": "filtrée par le fournisseur",
};
const METRICS = [
  { id: "duration", label: "Temps de travail", kind: "ms" },
  { id: "requests", label: "Requêtes", kind: "n" },
  { id: "tools", label: "Appels d’outils", kind: "n" },
  { id: "errors", label: "Erreurs", kind: "n" },
  { id: "tokensIn", label: "Tokens lus", kind: "n" },
  { id: "tokensOut", label: "Tokens générés", kind: "n" },
  { id: "write", label: "Écriture médiane", kind: "tps" },
  { id: "ttft", label: "1er token médian", kind: "ms" },
  { id: "cost", label: "Coût", kind: "money" },
];

const plural = (n, word) => `${n} ${word}${n > 1 ? "s" : ""}`;

const text = (value, props) => ui.text(value, { ...MICRO, color: "text-faint", ...props });
const cell = (value, props) => text(value, { truncate: true, shrink: true, minW: 0, ...props });
const paragraph = (value, w, props) => text(value, { w, wrap: true, ...props });
const right = (value, w, props) =>
  ui.row({ w, justify: "end", shrink: false }, [
    text(value, { tabular: true, noWrap: true, ...props }),
  ]);

function press(key, label, onPress, children, props) {
  return ui.row(
    {
      key,
      role: "button",
      focusable: true,
      w: "full",
      minH: 24,
      gap: 6,
      align: "center",
      radius: 3,
      cursor: "pointer",
      hover: "surface-hover",
      hoverTransition: 0.14,
      label,
      help: label,
      onPress,
      ...props,
    },
    children,
  );
}

function toggle(view, fire, id) {
  return () => {
    if (view.open.has(id)) view.open.delete(id);
    else view.open.add(id);
    fire();
  };
}

/** A titled sub-menu: its summary tells whether it is worth opening. */
function section(env, id, title, summary, body) {
  const open = env.view.open.has(id);
  return ui.col({ key: `sec-${id}`, w: "full", gap: 4 }, [
    press(
      `open-${id}`,
      `${title} : ${summary}. ${open ? "Replier" : "Déplier"}`,
      toggle(env.view, env.fire, id),
      [
        ui.icon(open ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }),
        ui.text(title, { ...LINE_MED, color: "text-chrome", noWrap: true }),
        ui.row({ grow: 1, shrink: true, minW: 0, justify: "end" }, [
          cell(summary, { tabular: true }),
        ]),
      ],
      { h: 28, px: 4 },
    ),
    ...(open ? [ui.col({ ...CARD }, body().filter(Boolean))] : []),
  ]);
}

function alertsCard(env, alerts) {
  const inner = env.width - 22;
  if (!alerts.length)
    return ui.row({ key: "alerts", ...CARD, gap: 8, align: "center" }, [
      ui.icon("check", { size: 14, color: "status-success" }),
      cell("Rien à signaler dans cette session.", { ...SUB, color: "text-muted", grow: 1 }),
    ]);
  return ui.col({ key: "alerts", ...CARD, gap: 8 }, [
    ui.text("À surveiller", { ...LINE_MED, color: "text-chrome" }),
    ...alerts.map((a, i) =>
      ui.row({ key: `alert-${i}`, w: inner, gap: 8, align: "start" }, [
        ui.icon("warning", {
          size: 13,
          color: a.level === "bad" ? "status-danger" : "status-warning",
        }),
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
          ui.text(a.title, { ...SUB, color: "text-chrome", wrap: true }),
          ui.text(a.detail, { ...MICRO, color: "text-muted", wrap: true }),
        ]),
      ]),
    ),
  ]);
}

function partRow(env, part, total, color) {
  return ui.row({ key: `part-${part.id}`, w: env.width - 22, gap: 6, align: "center" }, [
    ui.box({ w: 8, h: 8, radius: 2, fill: color || "surface-3", shrink: false }),
    cell(part.label, { color: "text-muted", grow: 1 }),
    right(env.count(part.tokens), 46, { color: "text-chrome" }),
    right(`${total ? Math.round((part.tokens / total) * 100) : 0} %`, 36),
  ]);
}

function contextSection(env, context) {
  const share = context.limit
    ? `${Math.round((context.prompt / context.limit) * 100)} % de la fenêtre`
    : "dernière requête";
  return section(env, "context", "Contexte", `${env.count(context.prompt)} · ${share}`, () => {
    const inner = env.width - 22;
    const color = (id) => env.pal && env.color(PARTS[id]);
    const detail = env.view.open.has("context-detail");
    const list = (title, parts) => [
      text(title, { color: "text-muted" }),
      ...parts.slice(0, LISTED).map((p) => partRow(env, p, context.prompt)),
      parts.length > LISTED && text(`et ${parts.length - LISTED} de plus, plus petits`),
    ];
    return [
      ui.row(
        { key: "context-bar", w: inner, h: 6, gap: 1, radius: 2, fill: "surface-3" },
        context.parts
          .filter((p) => p.tokens > 0)
          .map((p) => ui.box({ grow: p.tokens, h: 6, fill: color(p.id) })),
      ),
      ...context.parts.map((p) => partRow(env, p, context.prompt, color(p.id))),
      paragraph("Total mesuré ; la répartition est estimée (4 caractères par token).", inner),
      press(
        "context-detail",
        detail ? "Masquer le détail" : "Détail par outil et par partie du prompt",
        toggle(env.view, env.fire, "context-detail"),
        [
          text(detail ? "Masquer le détail" : "Détail par outil et par partie", {
            color: "text-muted",
          }),
        ],
      ),
      ...(detail
        ? [
            ...list("Outils les plus lourds", context.tools),
            ...list("Prompt système", context.system),
          ]
        : []),
    ];
  });
}

function toolsSection(env, tools) {
  const calls = tools.reduce((sum, t) => sum + t.calls, 0);
  const failures = tools.reduce((sum, t) => sum + t.failures, 0);
  const summary = `${plural(calls, "appel")}${failures ? ` · ${plural(failures, "échec")}` : ""}`;
  return section(env, "tools", "Outils", summary, () => {
    const inner = env.width - 22;
    if (!tools.length) return [text("Aucun appel d’outil pour l’instant.")];
    return tools.map((t) =>
      ui.col({ key: `tool-${t.inner ? "inner-" : ""}${t.name}`, w: inner, gap: 1 }, [
        ui.row({ w: inner, gap: 6, align: "center" }, [
          cell(t.name, { ...SUB, color: "text-chrome", grow: 1 }),
          t.failures > 0 &&
            text(plural(t.failures, "échec"), { color: "status-danger", noWrap: true }),
          right(`×${t.calls}`, 40, { color: "text-muted" }),
        ]),
        paragraph(
          t.inner
            ? "lancé depuis un autre outil (durée non mesurée)"
            : [
                t.medianMs !== undefined && `médiane ${env.ms(t.medianMs)}`,
                t.maxMs !== undefined && `max ${env.ms(t.maxMs)}`,
                `≈ ${env.count(t.tokens)} tokens de résultats`,
              ]
                .filter(Boolean)
                .join(" · "),
          inner,
          { tabular: true },
        ),
      ]),
    );
  });
}

function requestCard(env, r, inner) {
  const facts = [
    ["Modèle", [r.providerID, r.model].filter(Boolean).join("/")],
    ["Réglage", [r.agent, r.variant].filter(Boolean).join(" · ")],
    ["Arrêt", r.finish ? FINISH[r.finish] || r.finish : undefined],
    ["1er token", r.ttft === undefined ? undefined : env.ms(r.ttft)],
    [
      "Vitesses",
      [r.write && `écrit ${speed.tps(r.write)}`, r.read && `lit ${speed.tps(r.read)}`]
        .filter(Boolean)
        .join(" · "),
    ],
    [
      "Tokens",
      `${env.count(r.prompt)} lus (${Math.round(r.cached * 100)} % en cache) · ${env.count(r.output)} générés`,
    ],
    ["Cache perdu", r.cacheLost],
    ["Options", r.options && Object.keys(r.options).length ? JSON.stringify(r.options) : undefined],
    ["Machine", r.environment?.join("\n")],
  ].filter(([, value]) => value);
  const curve = (key, label, unit, values) => {
    const known = values.filter((v) => v !== undefined);
    if (known.length < 2) return false;
    return ui.col({ key, w: inner, gap: 2 }, [
      text(`${label} : jusqu’à ${Math.round(Math.max(...known))} ${unit}`, { color: "text-muted" }),
      speed.sparkline(`${key}-line`, known, inner, `${label} pendant la génération`),
    ]);
  };
  return ui.col(
    { key: `request-card-${r.id}`, w: inner, gap: 4, pb: 6 },
    [
      ...facts.map(([label, value]) =>
        ui.row({ w: inner, gap: 8, align: "start" }, [
          ui.box({ w: 68, shrink: false }, [text(label)]),
          ui.text(value, {
            ...MICRO,
            color: "text-chrome",
            wrap: true,
            grow: 1,
            shrink: true,
            minW: 0,
          }),
        ]),
      ),
      r.gpu &&
        curve(
          `gpu-load-${r.id}`,
          "Charge GPU",
          "%",
          r.gpu.map((s) => s.util),
        ),
      r.gpu &&
        curve(
          `gpu-vram-${r.id}`,
          "VRAM",
          "Mio",
          r.gpu.map((s) => s.vram),
        ),
      r.gpu &&
        curve(
          `gpu-temp-${r.id}`,
          "Température",
          "°C",
          r.gpu.map((s) => s.temp),
        ),
    ].filter(Boolean),
  );
}

function requestsSection(env, requests) {
  const cut = requests.filter((r) => r.cut).length;
  const summary = `${plural(requests.length, "récente")}${cut ? ` · ${plural(cut, "coupée")}` : ""}`;
  return section(env, "requests", "Requêtes", summary, () => {
    const inner = env.width - 22;
    return [
      paragraph("Touchez une requête pour sa fiche : réglages, machine, courbes du GPU.", inner),
      ...[...requests].reverse().flatMap((r) => {
        const open = env.view.request === r.id;
        return [
          press(
            `request-${r.id}`,
            `Requête ${r.n}, ${r.model}${r.cut ? ", coupée" : ""}`,
            () => {
              env.view.request = open ? undefined : r.id;
              env.fire();
            },
            [
              text(`#${r.n}`, { tabular: true, color: "text-muted", noWrap: true }),
              cell(r.model, { grow: 1 }),
              (r.cut || r.cacheLost) &&
                text(r.cut ? "coupée" : "cache perdu", {
                  color: r.cut ? "status-danger" : "status-warning",
                  noWrap: true,
                }),
              right(r.write ? speed.tps(r.write) : "—", 66, { color: "text-chrome" }),
            ].filter(Boolean),
            { w: inner },
          ),
          ...(open ? [requestCard(env, r, inner)] : []),
        ];
      }),
    ];
  });
}

function compareSection(env, compare) {
  const other = compare?.other;
  const name = (s) => s.title || s.id;
  const value = (summary, metric) => {
    const v = summary?.[metric.id];
    if (v === undefined) return "—";
    if (metric.kind === "ms") return env.ms(v);
    if (metric.kind === "tps") return speed.tps(v);
    if (metric.kind === "money") return v > 0 ? env.money(v) : "—";
    return env.count(v);
  };
  const choose = (id) => () => {
    env.view.other = id;
    env.refresh();
  };
  return section(env, "compare", "Comparer", other ? name(other) : "avec une autre session", () => {
    const inner = env.width - 22;
    if (!compare) return [text("Lecture des sessions…")];
    if (other) {
      const col = Math.min(74, Math.floor(inner * 0.28));
      const line = (key, label, a, b, strong) =>
        ui.row({ key, w: inner, gap: 6, align: "center" }, [
          cell(label, { grow: 1 }),
          right(a, col, { color: strong ? "text-muted" : "text-chrome" }),
          right(b, col, { color: strong ? "text-muted" : "text-chrome" }),
        ]);
      return [
        paragraph(`Autre : ${name(other)}`, inner, { color: "text-muted" }),
        line("cmp-head", "", "Ici", "Autre", true),
        ...METRICS.map((m) =>
          line(`cmp-${m.id}`, m.label, value(compare.current, m), value(other, m)),
        ),
        paragraph(
          `Modèles : ${compare.current?.models.join(", ") || "—"} / ${other.models.join(", ") || "—"}`,
          inner,
        ),
        press("compare-change", "Choisir une autre session", choose(undefined), [
          text("Choisir une autre session", { color: "text-muted" }),
        ]),
      ];
    }
    if (!compare.sessions.length) return [text("Aucune autre session enregistrée.")];
    return [
      paragraph(
        "Même tâche avec un autre modèle ou un autre prompt ? Choisissez la session.",
        inner,
      ),
      ...compare.sessions.map((s) =>
        press(`compare-${s.id}`, `Comparer avec ${name(s)}`, choose(s.id), [
          cell(name(s), { color: "text-muted", grow: 1 }),
        ]),
      ),
    ];
  });
}

function exportSection(env, ratings) {
  const rated = ratings.good + ratings.bad;
  return section(env, "export", "Exporter", "JSON, JSONL, OpenTelemetry", () => {
    const inner = env.width - 22;
    const item = (key, title, note, onPress, disabled) =>
      ui.col({ key: `row-${key}`, w: inner, gap: 1 }, [
        press(
          key,
          title,
          disabled ? undefined : onPress,
          [cell(title, { ...SUB, color: disabled ? "text-faint" : "text-chrome", grow: 1 })],
          { w: inner, disabled, cursor: disabled ? "default" : "pointer" },
        ),
        paragraph(note, inner),
      ]);
    return [
      item(
        "export-full",
        "Session complète (JSON)",
        "Conversation entière et traces.",
        env.exportFull,
      ),
      item(
        "export-dataset",
        "Réponses notées (JSONL)",
        rated
          ? `${plural(ratings.good, "bonne")}, ${plural(ratings.bad, "mauvaise")} : pour évaluer ou entraîner un modèle.`
          : "Notez d’abord une réponse depuis la page Trace.",
        () => env.convert("dataset"),
        !rated,
      ),
      item(
        "export-otlp",
        "OpenTelemetry (JSON)",
        "Durées et tokens seulement, sans le contenu : pour Phoenix, Langfuse…",
        () => env.convert("otlp"),
      ),
      paragraph("Fichiers écrits dans Téléchargements. Relisez-les avant de les partager.", inner),
    ];
  });
}

/** `env`: width, view, fire, refresh, count, ms, money, pal, color, exportFull, convert. */
function analysisPage(env, data) {
  const status = (value) =>
    ui.col({ key: "analysis-empty", ...CARD, py: 24, align: "center" }, [
      ui.text(value, { ...SUB, color: "text-muted", wrap: true, textAlign: "center" }),
    ]);
  const { analysis } = data;
  if (!analysis)
    return [
      status(
        data.failed
          ? "Analyse indisponible : rechargez le service OpenCode."
          : "Analyse de la session…",
      ),
    ];
  if (!analysis.recorded)
    return [status("Rien d’enregistré pour l’instant : l’analyse commence à la prochaine action.")];
  return [
    alertsCard(env, analysis.alerts),
    analysis.context && contextSection(env, analysis.context),
    toolsSection(env, analysis.tools),
    requestsSection(env, analysis.requests),
    compareSection(env, data.compare),
    exportSection(env, analysis.ratings),
    data.failed &&
      paragraph("Actualisation impossible : dernière analyse reçue.", env.width, {
        color: "status-warning",
      }),
  ].filter(Boolean);
}

module.exports = { analysisPage };
