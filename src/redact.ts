/**
 * Keeps credentials out of everything the plugin writes. Three layers: values the machine is known
 * to hold, the common shapes of secrets, and the output of calls that read secret files, which is
 * never kept. A secret printed bare by an arbitrary command has no shape and can still slip through.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const MASK = "[masqué]";
export const WITHHELD = "[contenu sensible non enregistré]";

const NAMES = "KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIALS?";
const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g, `$1 ${MASK}`],
  [/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/g, MASK],
  [/\b(glpat-[\w-]{16,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,})/g, MASK],
  [/\b(hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,})/g, MASK],
  // Credentials inside a URL.
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@"']+:)[^\s/@"']+@/gi, `$1${MASK}@`],
  // ENV_STYLE_NAME=value, whatever the value looks like, unless it only points elsewhere.
  [
    new RegExp(
      `\\b([A-Z0-9_]*(?:${NAMES})[A-Z0-9_]*\\s*=\\s*\\\\?["']?)(?!\\$|<|\\[|process\\.|os\\.)[^\\s"',;\\\\]{4,}`,
      "g",
    ),
    `$1${MASK}`,
  ],
  // "password": "value" in a configuration file.
  [
    /((?:api[_-]?key|token|secret|passw(?:or)?d|authorization)[\w-]*\\?["']\s*:\s*\\?["'])(?!\$|<|\{|Bearer |Basic |\[)[^\s"'\\]{6,}(?=\\?["'])/gi,
    `$1${MASK}`,
  ],
  // name: value or name=value, when the value mixes letters and digits like a key does.
  [
    /((?:api[_-]?key|token|secret|passw(?:or)?d|authorization)[\w-]*\s*[=:]\s*)(?=[^\s"',;\\]*\d)(?=[^\s"',;\\]*[A-Za-z])[^\s"',;\\]{12,}/gi,
    `$1${MASK}`,
  ],
];

const SECRET_NAME = new RegExp(`(${NAMES}|AUTH)`, "i");
const known = new Set<string>();

/** A value to mask wherever it appears. */
export function addSecret(value: unknown) {
  if (typeof value !== "string") return;
  const secret = value.replace(/^(Bearer|Basic)\s+/, "");
  // Placeholders such as "lm-studio" would mask ordinary words; paths name a secret without
  // being one.
  const word = /^[a-z-]+$/.test(secret) && secret.length < 20;
  if (secret.length >= 8 && !word && !secret.startsWith("/")) known.add(secret);
}

/** The secrets of this machine that the process can see. */
export function learnSecrets(env = process.env) {
  for (const [name, value] of Object.entries(env)) if (SECRET_NAME.test(name)) addSecret(value);
  try {
    const state = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
    addSecret(JSON.parse(readFileSync(join(state, "opencode", "service.json"), "utf8")).password);
  } catch {}
}

export function redact(text: string): string {
  for (const secret of known) if (text.includes(secret)) text = text.replaceAll(secret, MASK);
  for (const [pattern, replacement] of PATTERNS) text = text.replace(pattern, replacement);
  return text;
}

const SECRET_FILE =
  /(?:^|[/\s"'`=])(?:\.env(?:\.(?!example|sample|template)[\w-]+)?|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|ed25519|ecdsa)|[\w.-]*\.(?:pem|p12|pfx|key)|(?:credentials|auth|service|secrets?)\.(?:json|ya?ml|toml))(?![\w.-])/i;

/** Whether a tool's input points at a file that holds secrets. */
export function readsSecrets(input: unknown): boolean {
  if (typeof input === "string") return SECRET_FILE.test(input);
  if (!input || typeof input !== "object") return false;
  return Object.values(input).some(readsSecrets);
}

const OUTPUTS = new Set(["content", "output", "result", "metadata"]);

/** A copy with every string redacted, and the output of secret-reading calls withheld. */
export function sanitize<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map(sanitize) as T;
  if (!value || typeof value !== "object") return value;
  const withheld = "input" in value && readsSecrets(value.input);
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => {
      if (withheld && OUTPUTS.has(key)) return [key, WITHHELD];
      // A bare value under a telling name has no shape the patterns could recognise.
      if (typeof v === "string" && /^(api[_-]?key|password|passwd|secret|token)$/i.test(key))
        return [key, v ? MASK : v];
      return [key, sanitize(v)];
    }),
  ) as T;
}
