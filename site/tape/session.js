// session.js — record a live agent session into a tape, or replay a tape.
//
// The page runs the official runtime exactly as a site would. The TAPE router
// (sw.js) decides where its requests go: to the network while recording, to
// the tape while replaying. Nothing in the runtime is patched.

import {
  FORMAT, siteInfo, normalizeHost, rebase, transcriptDigest, transcriptLines,
  findSecrets, checkTape, summarize,
} from "./core.js";

export const DECK = siteInfo(new URL("../", import.meta.url).href);
// The runtime refuses a router without a key. During replay it gets this
// placeholder, which only ever reaches the service worker and is never stored.
const REPLAY_KEY = "tape-replay-no-key";
export const REPLAY_ROUTER = DECK.base + "tape/v1";
export const RUNTIME_ID = "agentic-web@84e1350";

// ---------------------------------------------------------------------------
// The router (service worker).

let controllerReady = null;

export function connectRouter() {
  if (!("serviceWorker" in navigator)) {
    return Promise.reject(new Error("This browser cannot run service workers, so it cannot play tapes."));
  }
  controllerReady ||= (async () => {
    await navigator.serviceWorker.register(new URL("../sw.js", import.meta.url), { type: "module", scope: DECK.base });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
      });
    }
    return navigator.serviceWorker.controller;
  })();
  return controllerReady;
}

function ask(message) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => reject(new Error("The tape router did not answer.")), 10_000);
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data);
    };
    navigator.serviceWorker.controller.postMessage(message, [channel.port2]);
  });
}

export async function arm(mode, { tape = null, speed = 0, modelOverride = "" } = {}) {
  await connectRouter();
  return ask({ type: "arm", mode, tape, speed, modelOverride });
}

export async function dump() {
  await connectRouter();
  return ask({ type: "dump" });
}

// Live events from the router: request, recorded, served, miss.
export function onRouterEvent(handler) {
  const listener = (event) => {
    if (event.data?.source === "tape-router") handler(event.data);
  };
  navigator.serviceWorker?.addEventListener("message", listener);
  return () => navigator.serviceWorker?.removeEventListener("message", listener);
}

// ---------------------------------------------------------------------------
// Running a session.

async function runtime() {
  const [{ Engine }, { TraceBus }] = await Promise.all([
    import("../runtime/engine.js"),
    import("../runtime/trace.js"),
  ]);
  return { Engine, TraceBus };
}

// mode "record": key is the visitor's own key, kept in memory for this call only.
// mode "swap":   partner GET responses stay frozen from tape; model calls go live to routerOverride/modelOverride.
// mode "replay": tape is a checked tape; speed 0 answers at once, 1 at recorded pace.
export async function runSession({
  mode, site = "", query = "", key = "", tape = null, speed = 0,
  routerOverride = "", modelOverride = "", onTrace = null,
}) {
  if ((mode === "record" || mode === "swap") && !key) throw new Error("This run needs your own API key.");
  if (mode === "replay" || mode === "swap") {
    const check = checkTape(tape);
    if (!check.ok) throw new Error("This tape is damaged: " + check.errors.slice(0, 3).join("; "));
    site = rebase(tape.session.site, DECK);
    query = tape.session.query;
  }
  const { Engine, TraceBus } = await runtime();
  const trace = new TraceBus();
  if (onTrace) trace.addEventListener("event", (event) => onTrace(event.detail));
  const armed = await arm(mode, { tape, speed, modelOverride });
  const engine = new Engine({
    originUrl: site,
    trace,
    sandboxWorkerUrl: new URL("../runtime/sandbox-worker.js", import.meta.url).href,
    byokKey: mode === "replay" ? REPLAY_KEY : key,
    routerOverride: mode === "replay" ? REPLAY_ROUTER : (routerOverride || ""),
  });
  const consent = [];
  const decisions = [...(tape?.consent || [])];
  engine.onConsent = async (info) => {
    const decision = mode === "replay" ? (decisions.shift()?.decision || "allow") : "allow";
    consent.push({ peer: normalizeHost(info.peerOrigin || "", DECK), decision });
    return decision;
  };
  let answer = null;
  let error = null;
  const started = performance.now();
  try {
    answer = (await engine.runTurn(query)).text;
  } catch (err) {
    error = String(err?.message || err);
  }
  const runMs = Math.round(performance.now() - started);
  const router = await dump();
  await arm("off");
  return {
    mode, site, query, answer, error, consent, runMs,
    network: engine.top?.network?.name || "",
    trace: JSON.parse(JSON.stringify(trace.export())),
    armedAt: armed.armedAt,
    entries: router.entries,
    served: router.served,
    unused: router.unused,
  };
}

// ---------------------------------------------------------------------------
// Tapes.

// Spans for the waterfall: start and end in ms from the moment recording began.
// base resolves partner references such as /demos/almanac/almanac.
export function timelineOf(traceExport, armedAt, base = DECK.base) {
  const spans = new Map();
  const order = [];
  const keep = ["origin", "peerOrigin", "network", "agent", "tool", "model", "url", "method", "isTopFrontMan"];
  for (const ev of traceExport.events || []) {
    const at = Math.max(0, (ev.wall || armedAt) - armedAt);
    if (ev.phase === "start") {
      const span = {
        id: ev.id, parent: ev.parent ?? null, kind: ev.kind,
        label: ev.agent || ev.tool || ev.network || ev.model || ev.kind,
        startMs: at, endMs: null, status: "running",
      };
      for (const field of keep) if (ev[field] !== undefined) span[field] = ev[field];
      if (ev.kind === "model_call") span.toolNames = ev.toolNames || [];
      if (ev.kind === "remote_fetch" && ev.url) {
        try {
          span.site = new URL(ev.url, base).href.replace(/[^/]*$/, "");
        } catch {
          span.site = "";
        }
      }
      spans.set(ev.id, span);
      order.push(span);
    } else if (ev.phase === "end") {
      const span = spans.get(ev.id);
      if (!span) continue;
      span.endMs = Math.max(span.startMs, at);
      span.status = ev.status || "ok";
      if (ev.error) span.error = String(ev.error).slice(0, 300);
      if (ev.kind === "model_call") {
        span.finish = ev.finishReason || "";
        span.toolCalls = ev.toolCalls || [];
        if (ev.usage) span.usage = ev.usage;
        if (ev.respModel) span.model = ev.respModel;
      }
      if (ev.kind === "tool" && ev.resultPreview) span.result = String(ev.resultPreview).slice(0, 240);
      if (ev.kind === "remote_call" && ev.responsePreview) span.result = String(ev.responsePreview).slice(0, 300);
    } else if (ev.phase === "note") {
      const note = {
        id: `n${order.length}`, parent: ev.parent ?? null, kind: ev.kind, note: true,
        label: ev.what || ev.reason || ev.kind, startMs: at, endMs: at, status: ev.status || "note",
      };
      for (const field of ["reason", "target", "agent", "remoteCalls", "agentCalls", "decision", "peerOrigin"]) {
        if (ev[field] !== undefined) note[field] = ev[field];
      }
      order.push(note);
    }
  }
  return order.map((span) => ({ ...span, endMs: span.endMs ?? span.startMs }));
}

export async function makeTape(result, {
  title = "", note = "", model = "", router = "", sourceUrl = "", sourceAuthor = "", swappedFrom = "",
} = {}) {
  if (result.mode !== "record" && result.mode !== "swap") throw new Error("Only a recording or model-swap makes a tape.");
  const session = {
    site: normalizeHost(result.site, DECK),
    network: result.network,
    query: result.query,
    recordedOn: new Date().toISOString().slice(0, 10),
    runtime: RUNTIME_ID,
    model,
  };
  if (router) session.router = router;
  if (sourceUrl) session.sourceUrl = sourceUrl;
  if (sourceAuthor) session.sourceAuthor = sourceAuthor;
  if (swappedFrom) session.swappedFrom = swappedFrom;
  const tape = {
    format: FORMAT,
    title: title || result.query.slice(0, 80),
    note,
    session,
    answer: result.answer === null ? null : normalizeHost(result.answer, DECK),
    error: result.error === null ? null : normalizeHost(result.error, DECK),
    consent: result.consent,
    transcript: {
      digest: await transcriptDigest(result.trace, { site: DECK }),
      lines: transcriptLines(result.trace).map((line) => normalizeHost(line, DECK)),
    },
    timeline: JSON.parse(normalizeHost(JSON.stringify(timelineOf(result.trace, result.armedAt, result.site)), DECK)),
    stats: { runMs: result.runMs },
    entries: result.entries,
  };
  tape.summary = summarize(tape);
  return tape;
}

// Throws if a tape carries a credential. keys: exact strings that must not appear.
export function assertClean(tape, keys = []) {
  const text = JSON.stringify(tape);
  for (const key of keys) {
    if (key && text.includes(key)) throw new Error("The tape contains your API key. It was not saved.");
  }
  const hits = findSecrets(text);
  if (hits.length) throw new Error("The tape looks like it contains a credential (" + hits.join(", ") + "). It was not saved.");
  return true;
}

// Compare a replay with its tape.
export async function verifyReplay(tape, result) {
  const digest = await transcriptDigest(result.trace, { site: DECK });
  const misses = result.served.filter((s) => !s.hit && !s.live);
  const live = result.served.filter((s) => s.live).map((s) => s.url);
  const lines = transcriptLines(result.trace).map((line) => normalizeHost(line, DECK));
  const answer = result.answer === null ? null : normalizeHost(result.answer, DECK);
  return {
    digest,
    stable: digest === tape.transcript?.digest,
    answerMatches: answer === tape.answer,
    misses: misses.length,
    missed: misses.map((s) => `${s.kind} ${s.url}`),
    live,
    unusedModelCalls: result.unused.length,
    matchKinds: [...new Set(result.served.filter((s) => s.hit).map((s) => s.match))],
    lines,
  };
}
