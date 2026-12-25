// sw.js — the TAPE router.
//
// A service worker that sits between the agent runtime and the network.
//   record: session traffic (model calls and the files the runtime reads from
//           sites and partners) goes to the network as usual; a copy of each
//           exchange is kept. Request headers are never kept.
//   replay: the same requests are answered from a tape. Nothing leaves the
//           browser, and no API key is needed.
//   off:    the worker stands aside.
// The deck's own files are never recorded or replayed (see isSessionRequest).

import { requestKeys, siteInfo, rebase, normalizeHost } from "./tape/core.js";
import { TapeIndex, isSessionRequest } from "./tape/router.js";

const SCOPE = self.registration.scope;
const SITE = siteInfo(SCOPE);
const STATE_CACHE = "tape-router-v1";
const STATE_URL = SCOPE + "__tape/state.json";
const NULL_BODY = new Set([101, 204, 205, 304]);

let state = null; // { mode, armedAt, speed, tape, clientId }
let recording = [];
let served = [];
let index = null;
let arrival = 0;
let pending = [];

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

async function save() {
  const cache = await caches.open(STATE_CACHE);
  const doc = JSON.stringify({ state, recording, arrival });
  await cache.put(STATE_URL, new Response(doc, { headers: { "Content-Type": "application/json" } }));
}

// A worker can be stopped between events; its state lives in Cache Storage.
async function load() {
  if (state) return state;
  const cache = await caches.open(STATE_CACHE);
  const saved = await cache.match(STATE_URL);
  if (!saved) return null;
  const doc = await saved.json();
  state = doc.state;
  recording = doc.recording || [];
  arrival = doc.arrival || 0;
  if (state?.mode === "replay" || state?.mode === "swap") index = new TapeIndex(state.tape?.entries || []);
  return state;
}

async function tell(message) {
  const clients = await self.clients.matchAll({ type: "window" });
  for (const client of clients) client.postMessage({ source: "tape-router", ...message });
}

self.addEventListener("message", (event) => {
  const port = event.ports[0];
  const msg = event.data || {};
  const reply = (value) => port?.postMessage(value);
  event.waitUntil((async () => {
    if (msg.type === "arm") {
      const mode = ["record", "replay", "swap", "off"].includes(msg.mode) ? msg.mode : "off";
      const hasTape = mode === "replay" || mode === "swap";
      // Only the page that armed the router is recorded, swapped or replayed.
      // Another tab, or the same page after a reload, goes to the network as usual.
      state = {
        mode, armedAt: Date.now(), speed: Number(msg.speed) || 0,
        modelOverride: String(msg.modelOverride || "").trim(),
        tape: hasTape ? msg.tape : null, clientId: event.source?.id || "",
      };
      recording = [];
      served = [];
      arrival = 0;
      pending = [];
      index = hasTape ? new TapeIndex(msg.tape?.entries || []) : null;
      await save();
      reply({ ok: true, mode, armedAt: state.armedAt, entries: msg.tape?.entries?.length || 0 });
    } else if (msg.type === "dump") {
      await Promise.all(pending);
      await load();
      reply({
        ok: true,
        mode: state?.mode || "off",
        armedAt: state?.armedAt || 0,
        entries: [...recording].sort((a, b) => a.id - b.id),
        served,
        unused: index ? index.unusedModelCalls() : [],
      });
    } else {
      reply({ ok: false, error: `unknown message: ${msg.type}` });
    }
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.mode === "navigate") return;
  if (!isSessionRequest({ method: req.method, url: req.url, scope: SCOPE })) return;
  // Known to be off, or armed by another page: stand aside without a round trip.
  if (state && (state.mode === "off" || (state.clientId && event.clientId !== state.clientId))) return;
  event.respondWith(handle(event, req));
});

function rewriteModelBody(bodyText, modelOverride) {
  if (!modelOverride || !bodyText) return bodyText;
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed && typeof parsed === "object") {
      parsed.model = modelOverride;
      return JSON.stringify(parsed);
    }
  } catch {}
  return bodyText;
}

async function handle(event, req) {
  const st = await load();
  if (!st || st.mode === "off" || (st.clientId && event.clientId !== st.clientId)) return fetch(req);
  const kind = req.method === "GET" ? "get" : "llm";
  const origBodyText = kind === "llm" ? await req.clone().text() : "";
  // Hash keys from what the unmodified runtime asked, so offline replay matches
  // even when record/swap routed the call through a different model override.
  const keys = await requestKeys({ method: req.method, url: req.url, bodyText: origBodyText, site: SITE });
  let forwardReq = req;
  if (kind === "llm" && (st.mode === "record" || st.mode === "swap") && st.modelOverride) {
    const nextBody = rewriteModelBody(origBodyText, st.modelOverride);
    if (nextBody !== origBodyText) {
      try { keys.body = JSON.parse(nextBody); } catch {}
      const headers = new Headers(req.headers);
      headers.delete("content-length");
      forwardReq = new Request(req.url, { method: req.method, headers, body: nextBody });
    }
  }
  const id = arrival++;
  if (st.mode === "record") return record(event, forwardReq, kind, keys, id);
  if (st.mode === "swap") {
    if (kind === "llm") return record(event, forwardReq, kind, keys, id);
    return replay(req, kind, keys, id, { copyToRecording: true, event });
  }
  return replay(req, kind, keys, id);
}

async function record(event, req, kind, keys, id) {
  const startMs = Date.now() - state.armedAt;
  tell({ type: "request", id, kind, url: keys.url, startMs });
  let response;
  const target = (kind === "get" && SCOPE !== SITE.origin + "/" && req.url.startsWith(SITE.origin + "/demos/"))
    ? SCOPE + req.url.slice(SITE.origin.length + 1)
    : req;
  try {
    response = await fetch(target);
  } catch (error) {
    const endMs = Date.now() - state.armedAt;
    keep({ id, kind, method: req.method, url: keys.url, key: keys.key, looseKey: keys.looseKey,
      request: keys.body, response: { status: 0, contentType: "", body: "", error: String(error?.message || error) },
      startMs, endMs });
    throw error;
  }
  const copy = response.clone();
  const done = (async () => {
    const body = NULL_BODY.has(copy.status) ? "" : await copy.text();
    keep({
      id, kind, method: req.method, url: keys.url, key: keys.key, looseKey: keys.looseKey,
      request: keys.body,
      response: { status: copy.status, contentType: copy.headers.get("Content-Type") || "", body: normalizeHost(body, SITE) },
      startMs,
      endMs: Date.now() - state.armedAt,
    });
    await save();
  })();
  pending.push(done);
  event.waitUntil(done);
  return response;
}

function keep(entry) {
  recording.push(entry);
  tell({ type: "recorded", id: entry.id, kind: entry.kind, url: entry.url, status: entry.response.status,
    startMs: entry.startMs, endMs: entry.endMs });
}

async function replay(req, kind, keys, id, { copyToRecording = false, event = null } = {}) {
  const at = Date.now() - state.armedAt;
  const found = index.take(keys, kind);
  // A file of the deck itself that the recording never read (the runtime checks
  // the deck's manifest when it is pointed at the replay router) is read live.
  // Model calls, partner sites and demo sites never are.
  const deckFile = kind === "get" && req.url.startsWith(SCOPE) && !req.url.startsWith(SCOPE + "demos/");
  const subpathManifestProbe = kind === "get" && SCOPE !== SITE.origin + "/" && req.url === SITE.origin + "/agent-manifest.json";
  if (!found && (deckFile || subpathManifestProbe)) {
    served.push({ id, kind, url: keys.url, key: keys.key, hit: false, live: true, at });
    tell({ type: "live", id, kind, url: keys.url, at });
    return fetch(subpathManifestProbe ? SCOPE + "agent-manifest.json" : req);
  }
  if (!found) {
    served.push({ id, kind, url: keys.url, key: keys.key, hit: false, at });
    tell({ type: "miss", id, kind, url: keys.url, at });
    const what = kind === "llm" ? "model call" : `request for ${keys.url}`;
    const message = `TAPE MISS: this tape has no recorded answer for this ${what}. The session has drifted from the recording.`;
    return new Response(JSON.stringify({ error: { message, type: "tape_miss" } }), {
      status: 409,
      headers: { "Content-Type": "application/json" },
    });
  }
  const { entry, match } = found;
  if (state.speed > 0 && match !== "repeat") {
    await new Promise((resolve) => setTimeout(resolve, (entry.endMs - entry.startMs) / state.speed));
  }
  const doneAt = Date.now() - state.armedAt;
  served.push({ id, kind, url: keys.url, entryId: entry.id, match, hit: true, at, doneAt });
  tell({ type: "served", id, entryId: entry.id, kind, match, url: keys.url, at });
  if (copyToRecording) {
    keep({
      id, kind, method: entry.method || req.method, url: keys.url, key: keys.key, looseKey: keys.looseKey,
      request: entry.request ?? null,
      response: entry.response,
      startMs: at,
      endMs: doneAt,
    });
    const done = save();
    pending.push(done);
    event?.waitUntil(done);
  }
  const { status, contentType, body } = entry.response;
  if (!status) return Response.error();
  return new Response(NULL_BODY.has(status) ? null : rebase(body, SITE), {
    status,
    headers: { "Content-Type": contentType || "application/octet-stream", "X-Tape-Entry": String(entry.id) },
  });
}
