// core.js — the TAPE format.
//
// Canonical JSON, request keys, tape checks, usage and cost, and the canonical
// transcript of a run. Pure functions only: the same file runs in the service
// worker, in the page and in Node tests, so a key computed in one place is the
// key computed everywhere.

export const FORMAT = "tape/1";

// The runtime's per-message limits (engine.js, MVP profile 0.3).
export const LIMITS = Object.freeze({
  partnerCalls: 4,
  callsPerPartner: 1,
  agentInvocations: 24,
  deadlineMs: 90_000,
  depth: 5,
});

// ---------------------------------------------------------------------------
// Canonical JSON: object keys sorted, undefined fields dropped. Array order is
// kept, because order inside a model request is meaningful.

export function stable(value) {
  if (value === null || typeof value !== "object") {
    return value === undefined ? "null" : JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stable(value[k])).join(",") + "}";
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Where the deck is served from. A tape recorded on one host must replay on
// another, so the site's own address is replaced by placeholders before keys
// and transcripts are compared.

export function siteInfo(baseUrl) {
  const url = new URL(baseUrl);
  const base = url.href.endsWith("/") ? url.href : url.href + "/";
  return { base, origin: url.origin, host: url.host };
}

// Normalise a visitor-supplied public agentic site URL into a trailing-slash
// base URL and its agent-manifest.json address. Accepts bare directories,
// index.html links, or direct agent-manifest.json links.
export function normalizeSiteUrl(raw) {
  const text = String(raw || "").trim();
  if (!text) throw new Error("Enter the URL of a public agentic website.");
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("Enter a full http:// or https:// website URL.");
  }
  if (!/^https?:$/.test(url.protocol)) {
    throw new Error("Only http:// and https:// website URLs are supported.");
  }
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/(agent-manifest\.json|index\.html?)$/i, "/");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  const base = url.href;
  return { base, origin: url.origin, host: url.host, manifestUrl: base + "agent-manifest.json" };
}

// Replace the deck's own address with placeholders. Everything stored on a tape
// passes through here, so a tape recorded on one host replays on any other.
export function normalizeHost(text, site) {
  let out = String(text);
  if (site) {
    out = out.split(site.base).join("{site}/");
    if (site.base !== site.origin + "/") {
      out = out.split(site.origin + "/demos/").join("{site}/demos/");
    }
    out = out.split(site.origin).join("{origin}");
    out = out.split(site.host).join("{host}");
  }
  return out;
}

// Also set aside the runtime's per-page counters, which keep counting when a
// second session runs in the same page.
export function looseText(text, site) {
  return normalizeHost(text, site)
    .replace(/cruse-\d+/g, "cruse-#")
    .replace(/CRUSE presentation turn: s\d+/g, "CRUSE presentation turn: s#");
}

// Turn a normalised address back into one on the current site.
export function rebase(text, site) {
  return String(text)
    .split("{site}/").join(site.base)
    .split("{origin}").join(site.origin)
    .split("{host}").join(site.host);
}

// ---------------------------------------------------------------------------
// Request identity.

export function isModelCall(method, url) {
  if (String(method).toUpperCase() !== "POST") return false;
  try {
    return /\/chat\/completions\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

// Two keys per request. The exact key is the request itself, with only the deck's
// address set aside: method and URL for a file, the canonical body for a model
// call. The loose key also sets aside the runtime's counters, so it still matches
// after an earlier session in the same page. Request headers are never part of a
// key, and never stored: that is where the visitor's API key travels.
// Returns the keys and the request as it is stored (body for model calls).
export async function requestKeys({ method, url, bodyText = "", site = null }) {
  const cleanUrl = String(url).split("#")[0];
  if (!isModelCall(method, cleanUrl)) {
    const key = `${String(method).toUpperCase()} ${normalizeHost(cleanUrl, site)}`;
    return { key, looseKey: key, url: normalizeHost(cleanUrl, site), body: null };
  }
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    body = String(bodyText);
  }
  const exact = normalizeHost(stable(body), site);
  return {
    key: "LLM " + (await sha256Hex(exact)),
    looseKey: "LLM~" + (await sha256Hex(looseText(exact, site))),
    url: normalizeHost(cleanUrl, site),
    body: JSON.parse(exact),
  };
}

// ---------------------------------------------------------------------------
// Tape checks. A tape is read whole and checked before anything uses it.

const KINDS = new Set(["llm", "get"]);

export function checkTape(doc) {
  const errors = [];
  const fail = (path, message) => errors.push(`${path}: ${message}`);
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, errors: ["tape: not a JSON object"] };
  }
  if (doc.format !== FORMAT) fail("format", `expected "${FORMAT}"`);
  const s = doc.session;
  if (!s || typeof s !== "object") {
    fail("session", "missing");
  } else {
    for (const field of ["site", "network", "query"]) {
      if (typeof s[field] !== "string" || !s[field]) fail(`session.${field}`, "must be a non-empty string");
    }
  }
  if (!Array.isArray(doc.entries)) {
    fail("entries", "must be a list");
  } else {
    const ids = new Set();
    doc.entries.forEach((e, i) => {
      const p = `entries[${i}]`;
      if (!e || typeof e !== "object") return fail(p, "must be an object");
      if (!Number.isInteger(e.id) || e.id < 0) fail(`${p}.id`, "must be a whole number");
      else if (ids.has(e.id)) fail(`${p}.id`, "repeats an earlier id");
      else ids.add(e.id);
      if (!KINDS.has(e.kind)) fail(`${p}.kind`, 'must be "llm" or "get"');
      if (typeof e.url !== "string" || !/^(https?:\/\/|\{site\}\/|\{origin\})/.test(e.url)) fail(`${p}.url`, "must be an http(s) URL or start with {site}/");
      if (typeof e.key !== "string" || typeof e.looseKey !== "string") fail(`${p}.key`, "both keys are required");
      const r = e.response;
      if (!r || !Number.isInteger(r.status) || typeof r.body !== "string" || typeof r.contentType !== "string") {
        fail(`${p}.response`, "needs status, contentType and body");
      }
      if (!(Number.isFinite(e.startMs) && Number.isFinite(e.endMs) && e.endMs >= e.startMs && e.startMs >= 0)) {
        fail(`${p}.startMs`, "start and end must be finite, ordered and not negative");
      }
    });
  }
  if (doc.consent !== undefined && !Array.isArray(doc.consent)) fail("consent", "must be a list");
  if (doc.transcript !== undefined && !/^[0-9a-f]{64}$/.test(doc.transcript?.digest || "")) {
    fail("transcript.digest", "must be a sha256 hex digest");
  }
  return { ok: errors.length === 0, errors };
}

// Credentials that must never be on a tape. The page also checks for the exact
// key it was given; these patterns catch keys from anywhere else.
const SECRET_PATTERNS = [
  /sk-or-v1-[0-9a-f]{16,}/i,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /"authorization"\s*:/i,
];

export function findSecrets(text) {
  const hits = [];
  for (const pattern of SECRET_PATTERNS) {
    const m = String(text).match(pattern);
    if (m) hits.push(m[0].slice(0, 12) + "…");
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Usage and cost. Money is kept in whole nano-dollars (1e-9 USD).

// USD per million tokens, input and output, for models without a reported cost.
const PRICE_PER_MTOK = {
  "openai/gpt-4o-mini": [0.15, 0.6],
  "openai/gpt-4.1-mini": [0.4, 1.6],
  "openai/gpt-4.1-nano": [0.1, 0.4],
};

export function usageOf(entry) {
  if (entry?.kind !== "llm") return null;
  const { body = "", contentType = "" } = entry.response || {};
  let usage = null;
  let model = entry.request?.model || "";
  const read = (obj) => {
    if (obj?.usage) usage = obj.usage;
    if (obj?.model) model = obj.model;
  };
  if (/event-stream/.test(contentType)) {
    for (const line of body.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        read(JSON.parse(data));
      } catch {
        // A keep-alive comment or a torn line: not usage.
      }
    }
  } else {
    try {
      read(JSON.parse(body));
    } catch {
      return null;
    }
  }
  if (!usage) return null;
  const promptTokens = Number(usage.prompt_tokens) || 0;
  const completionTokens = Number(usage.completion_tokens) || 0;
  let costNano = null;
  if (typeof usage.cost === "number" && Number.isFinite(usage.cost)) {
    costNano = Math.round(usage.cost * 1e9);
  } else {
    const price = PRICE_PER_MTOK[entry.request?.model] || PRICE_PER_MTOK[model];
    if (price) costNano = Math.round(promptTokens * price[0] * 1000 + completionTokens * price[1] * 1000);
  }
  return { model, promptTokens, completionTokens, costNano };
}

// One format for money everywhere on the page: a run costs fractions of a
// cent, so six decimals, the precision the router reports.
export function formatUsd(nano) {
  if (nano === null || nano === undefined) return "n/a";
  return "$" + (nano / 1e9).toFixed(6);
}

export function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

// The site a file belongs to: the URL without its last segment.
export function siteOf(url) {
  return String(url).replace(/[^/]*$/, "");
}

// One line per tape for lists and diffs.
export function summarize(tape) {
  const entries = tape.entries || [];
  const home = siteOf(tape.session?.site || "");
  const llm = entries.filter((e) => e.kind === "llm");
  let promptTokens = 0;
  let completionTokens = 0;
  let costNano = 0;
  let costKnown = llm.length > 0;
  for (const e of llm) {
    const u = usageOf(e);
    if (!u) {
      costKnown = false;
      continue;
    }
    promptTokens += u.promptTokens;
    completionTokens += u.completionTokens;
    if (u.costNano === null) costKnown = false;
    else costNano += u.costNano;
  }
  const partners = [...new Set(entries
    .filter((e) => e.kind === "get" && /\/agent-manifest\.json$/.test(e.url))
    .map((e) => siteOf(e.url))
    .filter((site) => site !== home))].sort();
  const elapsedMs = entries.reduce((max, e) => Math.max(max, e.endMs), 0);
  return {
    modelCalls: llm.length,
    files: entries.length - llm.length,
    partners,
    promptTokens,
    completionTokens,
    costNano: costKnown ? costNano : null,
    elapsedMs: Math.round(tape.stats?.runMs ?? elapsedMs),
  };
}

// ---------------------------------------------------------------------------
// The canonical transcript of a run.
//
// A runtime trace is ordered by arrival, so parallel branches interleave
// differently from run to run. The transcript is the span tree instead: each
// span's children in the order that span started them, which the code fixes and
// timing does not. Clocks and span ids are removed. Route fields (which router
// answered, and how it was paid) are removed too: a replay uses another router
// by design.

const TIMING = new Set(["t", "wall", "startedAt", "durationMs", "seq"]);
const STRUCTURE = new Set(["id", "parent", "phase"]);
const ROUTE = new Set(["endpoint", "routerHost", "keySource", "streamChunk"]);
// The runtime cuts these to a fixed length before this site's address is
// replaced by a placeholder, so where the cut falls depends on how long the
// host name is. They only repeat text the transcript already pins: each model
// request carries the tool results in full, and the answer is compared whole.
const PREVIEW = new Set(["preview", "resultPreview", "answerPreview", "responsePreview"]);

function fieldsOf(event, dropRoute) {
  const fields = {};
  for (const [key, value] of Object.entries(event)) {
    if (TIMING.has(key) || STRUCTURE.has(key) || PREVIEW.has(key)) continue;
    if (dropRoute && ROUTE.has(key)) continue;
    fields[key] = value;
  }
  return fields;
}

export function canonicalTranscript(traceExport, { dropRoute = true } = {}) {
  const root = { kind: "session", fields: {}, children: [] };
  const spans = new Map();
  for (const event of traceExport?.events || []) {
    const parent = (event.parent != null && spans.get(event.parent)) || root;
    if (event.phase === "start") {
      const node = { kind: event.kind, fields: fieldsOf(event, dropRoute), children: [] };
      spans.set(event.id, node);
      parent.children.push(node);
    } else if (event.phase === "update" || event.phase === "end") {
      const node = spans.get(event.id);
      if (node) node.fields = { ...node.fields, ...fieldsOf(event, dropRoute) };
    } else if (event.phase === "note") {
      parent.children.push({ kind: event.kind, note: true, fields: fieldsOf(event, dropRoute), children: [] });
    }
  }
  return root;
}

// The digest a tape stores and every replay must reproduce.
export async function transcriptDigest(traceExport, { site = null } = {}) {
  return sha256Hex(looseText(stable(canonicalTranscript(traceExport)), site));
}

// Flat, readable lines of a transcript, for diffs and tests.
export function transcriptLines(traceExport) {
  const lines = [];
  const walk = (node, depth) => {
    if (node.kind !== "session") lines.push("  ".repeat(depth) + describe(node));
    for (const child of node.children) walk(child, node.kind === "session" ? 0 : depth + 1);
  };
  walk(canonicalTranscript(traceExport), 0);
  return lines;
}

function describe(node) {
  const f = node.fields;
  const name = f.agent || f.tool || f.network || f.what || f.target || f.peerOrigin || f.model || "";
  const status = f.status && f.status !== "ok" ? ` [${f.status}]` : "";
  const reason = f.reason ? ` (${f.reason})` : "";
  return `${node.note ? "·" : ""}${node.kind}${name ? " " + name : ""}${status}${reason}`;
}
