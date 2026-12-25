// The deck: plays the sample tapes, compares two tapes, runs the Trace Doctor's
// free check, and records new tapes with the visitor's own key.
//
// Tape content is data from a file, so it only ever reaches the page as text
// nodes, never as markup.

import { connectRouter, runSession, verifyReplay, makeTape, assertClean, onRouterEvent, DECK } from "./tape/session.js";
import { checkTape, findSecrets, summarize, rebase, formatUsd, normalizeSiteUrl, LIMITS } from "./tape/core.js";
import { rowsOf, joinEntries } from "./tape/timeline.js";
import { diffTapes, describeDiff, wordOverlap } from "./tape/diff.js";
import { diagnoseTape } from "./tape/doctor.js";

const SAMPLES = [
  { slug: "garden", file: "tapes/garden.tape.json", label: "Garden planner" },
  { slug: "garden-v2", file: "tapes/garden-v2.tape.json", label: "After a change" },
  { slug: "doctor", file: "tapes/doctor.tape.json", label: "Trace Doctor" },
  { slug: "open-docent", file: "tapes/open-docent.tape.json", label: "Open Docent (3 museums)" },
  { slug: "deadline-desk", file: "tapes/deadline-desk.tape.json", label: "Deadline Desk (gpt-4o-mini)" },
  { slug: "deadline-desk-swap", file: "tapes/deadline-desk-swap.tape.json", label: "Deadline Desk (gpt-4.1-mini swap)" },
];

const HALL = [
  {
    slug: "open-docent",
    file: "tapes/open-docent.tape.json",
    name: "Open Docent",
    author: "Alexdim06",
    pill: "3 cross-origin museum nodes",
    desc: "Multi-origin directory site querying Art Institute of Chicago, Cleveland Museum of Art, and The Met.",
  },
  {
    slug: "deadline-desk",
    file: "tapes/deadline-desk.tape.json",
    name: "Deadline Desk",
    author: "deadline-desk",
    pill: "openai/gpt-4o-mini · 4 calls",
    desc: "Live hackathon finder from the official directory, replayed offline with zero API key.",
  },
  {
    slug: "deadline-desk-swap",
    file: "tapes/deadline-desk-swap.tape.json",
    name: "Deadline Desk · Frozen Swap",
    author: "deadline-desk",
    pill: "Frozen site · gpt-4.1-mini",
    isSwap: true,
    compareWith: "deadline-desk",
    desc: "Partner & manifest fetches frozen bit-for-bit from the base tape; only LLM calls swapped to compare cost & drift.",
  },
  {
    slug: "speciate",
    file: "tapes/speciate.tape.json",
    name: "Speciate",
    author: "machmoon",
    pill: "Small-model variants",
    lazy: true,
    desc: "Evolves model-fitted variants of agent networks scored on deterministic runtime traces.",
  },
];

const $ = (selector) => document.querySelector(selector);
const tapes = []; // { id, label, tape }
let current = null;
let view = null; // the waterfall on screen: { rows, nodes }
let busy = false; // one session at a time: the router has a single state
let recorded = null;

const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---------------------------------------------------------------------------
// Small helpers.

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (name === "class") node.className = value;
    else if (name === "style") node.style.cssText = value;
    else if (name.includes("-") || name === "role" || name === "scope") node.setAttribute(name, value);
    else node[name] = value;
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

const seconds = (ms) => (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + " s";
const count = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const pretty = (name) => String(name || "").replace(/[_-]+/g, " ").trim();
const usd = (nano) => (nano === null || nano === undefined ? "" : formatUsd(nano));
const tokens = (n) => Number(n || 0).toLocaleString("en-US");
const isPartial = (text) => typeof text === "string" && /\bpartial answer\b/i.test(text);
const short = (digest) => (digest ? digest.slice(0, 12) + "…" : "none");
const byId = (id) => tapes.find((t) => t.id === id) || null;

function scrollToId(id) {
  document.getElementById(id)?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
}

function setBusy(on, button = null, text = "") {
  busy = on;
  for (const node of document.querySelectorAll("[data-session], #tape-list input")) node.disabled = on;
  if (button) {
    button.dataset.label ||= button.textContent;
    button.textContent = on ? text : button.dataset.label;
    button.setAttribute("aria-busy", String(on));
    if (on) button.disabled = true;
  }
}

// ---------------------------------------------------------------------------
// The tape list.

function addTape(tape, label, slug = "") {
  tape.timeline ||= [];
  tape.transcript ||= { digest: "", lines: [] };
  tape.summary ||= summarize(tape);
  const entry = { id: `t${tapes.length}`, slug, label, tape };
  tapes.push(entry);
  renderTapeChoices();
  return entry;
}

function renderTapeChoices() {
  const list = $("#tape-list");
  list.replaceChildren(el("legend", { class: "skip" }, "Choose a tape"));
  for (const t of tapes) {
    const input = el("input", { type: "radio", name: "tape", value: t.id, checked: t === current, disabled: busy });
    input.addEventListener("change", () => select(t.id));
    list.append(el("label", {}, input, el("span", {}, t.label)));
  }
  for (const id of ["#diff-a", "#diff-b", "#doctor-tape", "#swap-base"]) {
    const box = $(id);
    if (!box) continue;
    const keep = box.value;
    box.replaceChildren(...tapes.map((t) => el("option", { value: t.id }, t.label)));
    if (keep && byId(keep)) box.value = keep;
  }
}

async function ensureHallTape(item) {
  let existing = tapes.find((t) => t.slug === item.slug);
  if (existing) return existing;
  const res = await fetch(item.file);
  if (!res.ok) throw new Error(`${item.file}: HTTP ${res.status}`);
  const tape = await res.json();
  return addTape(tape, item.name, item.slug);
}

function renderHall() {
  const grid = $("#hall-grid");
  if (!grid) return;
  grid.replaceChildren(...HALL.map((item) => {
    const playBtn = el("button", { class: "btn btn-primary btn-compact", type: "button", "data-session": "" }, "Replay offline");
    playBtn.addEventListener("click", async () => {
      if (busy) return;
      try {
        const entry = await ensureHallTape(item);
        select(entry.id);
        scrollToId("player");
        play();
      } catch (err) {
        $("#verify").replaceChildren(el("span", { class: "bad" }, String(err?.message || err)));
      }
    });
    const actions = [playBtn];
    if (item.compareWith) {
      const cmpBtn = el("button", { class: "btn btn-secondary btn-compact", type: "button" }, "Compare swap");
      cmpBtn.addEventListener("click", async () => {
        const a = tapes.find((t) => t.slug === item.compareWith);
        const b = await ensureHallTape(item);
        if (a && b) {
          $("#diff-a").value = a.id;
          $("#diff-b").value = b.id;
          renderDiff();
          scrollToId("diff");
        }
      });
      actions.push(cmpBtn);
    }
    const shareBtn = el("button", { class: "btn btn-secondary btn-compact", type: "button" }, "Copy ?tape=");
    shareBtn.addEventListener("click", () => copyShareUrl(item.slug, shareBtn));
    actions.push(shareBtn);
    return el("article", { class: "hall-card" },
      el("div", { class: "hall-card-top" },
        el("span", { class: item.isSwap ? "hall-pill is-swap" : "hall-pill" }, item.pill),
        el("h3", {}, item.name),
        el("div", { class: "hall-meta" }, `by ${item.author} · ?tape=${item.slug}`),
        el("p", { class: "hall-desc" }, item.desc)),
      el("div", { class: "hall-actions" }, ...actions));
  }));
}

async function copyShareUrl(slug, button) {
  const url = new URL(location.href);
  if (slug) url.searchParams.set("tape", slug);
  else url.searchParams.delete("tape");
  try {
    await navigator.clipboard.writeText(url.href);
    const prev = button.textContent;
    button.textContent = "Copied!";
    setTimeout(() => { button.textContent = prev; }, 1600);
  } catch {
    prompt("Shareable replay URL:", url.href);
  }
}

function select(id) {
  const entry = byId(id);
  if (!entry || busy) return;
  current = entry;
  for (const input of document.querySelectorAll("#tape-list input")) input.checked = input.value === id;
  renderPlayer();
  renderAnswer(entry.tape.answer, { replayed: false });
  const verify = $("#verify");
  verify.dataset.state = "idle";
  verify.replaceChildren("Press Play to replay this run from the tape. Nothing goes to a model or a partner site.");
}

// ---------------------------------------------------------------------------
// The waterfall.

function partnerOfTool(row, rows) {
  const skipped = /^Skipped (.+?):/.exec(row.result || "");
  if (skipped) return pretty(skipped[1].replace(/\s*\(partner site\)$/i, "")).toLowerCase();
  const fetch = rows.find((r) => r.parent === row.id && r.kind === "remote_fetch" && r.url);
  return fetch ? pretty(fetch.url.split("/").filter(Boolean).pop()) : null;
}

function describeRow(row, rows) {
  const skipped = row.kind === "tool" && /^Skipped\b/.test(row.result || "");
  switch (row.kind) {
    case "agent":
      return { name: pretty(row.label), meta: row.partner ? "partner agent" : "agent" };
    case "model_call":
      return { name: "model call", meta: row.model || row.label };
    case "remote_fetch":
      return { name: "load partner network", meta: pretty((row.site || "").split("/").filter(Boolean).pop()) };
    case "remote_call":
      return { name: pretty(row.network || row.label), meta: "partner, run here" };
    case "tool": {
      const partner = partnerOfTool(row, rows);
      if (partner) return { name: `ask ${partner}`, meta: skipped ? "skipped by a limit" : "partner call", skipped, partner: true };
      return { name: pretty(row.label), meta: "tool" };
    }
    default:
      return { name: pretty(row.label), meta: pretty(row.kind) };
  }
}

// Ticks on round seconds. The last tick is at or after the end of the run, so
// the longest bar never runs into the edge of the scale.
function ticksFor(total) {
  const step = [250, 500, 1000, 2000, 2500, 5000, 10_000, 15_000, 30_000].find((s) => total / s <= 5) || 60_000;
  const end = Math.ceil(total / step) * step;
  const out = [];
  for (let t = 0; t <= end; t += step) out.push(t);
  return out;
}

// The limit a skipped call ran into: the diagnosis hit closest in time.
function limitAt(hits, ms) {
  let best = null;
  for (const hit of hits) if (!best || Math.abs(hit.atMs - ms) < Math.abs(best.atMs - ms)) best = hit;
  return best?.limit || "a limit";
}

function renderPlayer() {
  const { tape, label } = current;
  $("#tape-title").textContent = label;
  $("#tape-question").textContent = tape.session.query;
  const rows = joinEntries(rowsOf(tape.timeline), tape.entries);
  const total = Math.max(1, ...rows.map((r) => r.endMs));
  const ticks = ticksFor(total);
  const scale = ticks[ticks.length - 1] || total;
  const pct = (ms) => Math.max(0, Math.min(100, (ms / scale) * 100));
  const hits = diagnoseTape(tape).hits;
  $("#ticks").replaceChildren(...ticks.map((t, i) =>
    el("span", { style: `left:${pct(t)}%`, class: i > 0 && pct(t) > 96 ? "is-last" : "" }, `${t / 1000} s`)));

  const nodes = new Map();
  const body = $("#rows");
  body.replaceChildren();
  for (const row of rows) {
    const d = describeRow(row, rows);
    const tone = d.skipped ? "limit" : row.kind === "model_call" ? "model" : row.partner || d.partner || row.kind.startsWith("remote") ? "partner" : "local";
    const bar = el("div", { class: "bar", style: `left:${pct(row.startMs)}%;width:${Math.max(pct(row.endMs - row.startMs), 0.4)}%` });
    const used = row.promptTokens !== undefined ? tokens(row.promptTokens + row.completionTokens) : "";
    const node = el("div", { class: "wf-row" + (d.skipped ? " is-limit" : ""), role: "listitem", "data-tone": tone },
      el("span", { class: "name", style: `padding-left:${Math.min(row.depth, 6) * 12}px` },
        d.name, el("small", {}, d.meta),
        row.kind === "model_call" ? el("span", { class: "served-mark", "aria-hidden": "true" }, "✓") : null),
      el("div", { class: "track" }, bar, ...(d.skipped ? [
        el("span", { class: "limit-pin", style: `left:${pct(row.startMs)}%` }),
        el("span", { class: "pin-note", style: pct(row.startMs) > 60 ? `right:calc(${100 - pct(row.startMs)}% + 10px)` : `left:calc(${pct(row.startMs)}% + 10px)` }, limitAt(hits, row.startMs)),
      ] : [])),
      el("span", { class: "r" }, used),
      el("span", { class: "r cost" }, usd(row.costNano)));
    bar.style.setProperty("--fill", "1");
    body.append(node);
    nodes.set(row, { node, bar });
  }
  view = { rows, nodes };

  const s = tape.summary;
  const skipped = rows.filter((row) => describeRow(row, rows).skipped).length;
  $("#totals").replaceChildren(
    el("span", {}, `${count(s.modelCalls, "model call")}, ${count(s.partners.length, "partner site")}`,
      skipped ? el("span", { class: "skipped" }, `, ${count(skipped, "call")} skipped`) : null),
    el("span", {}, seconds(s.elapsedMs)),
    el("span", { class: "r" }, tokens(s.promptTokens + s.completionTokens)),
    el("span", { class: "r" }, usd(s.costNano)));
  $("#play").disabled = busy;
}

function paint(t) {
  for (const [row, { bar }] of view.nodes) {
    const span = Math.max(1, row.endMs - row.startMs);
    const fill = Math.max(0, Math.min(1, (t - row.startMs) / span));
    bar.style.setProperty("--fill", String(fill));
  }
}

function renderAnswer(text, { replayed }) {
  const tape = current.tape;
  const badges = $("#answer-badges");
  badges.replaceChildren(replayed
    ? el("span", { class: "badge badge-replay" }, "Replayed from the tape, not live")
    : el("span", { class: "badge badge-replay" }, `Recorded ${tape.session.recordedOn || ""} with ${tape.session.model || "a model"}`));
  if (isPartial(text)) badges.append(el("span", { class: "badge badge-partial" }, "Partial answer: a call was skipped"));
  $("#answer-text").textContent = text === null || text === undefined
    ? `The run ended with an error: ${rebase(tape.error || "unknown", DECK)}`
    : rebase(text, DECK);
  $("#answer-title").textContent = `Answer on the “${current.label}” tape`;
  const s = tape.summary;
  const skipped = diagnoseTape(tape).hits.length;
  const facts = [
    ["Network", tape.session.network],
    ["Recorded", tape.session.recordedOn || "date unknown"],
    ["Model", tape.session.model || "unknown"],
    ["Calls", [`${count(s.modelCalls, "model call")}, ${count(s.partners.length, "partner site")}`,
      skipped ? el("span", { class: "skipped" }, `, ${count(skipped, "call")} skipped`) : null]],
    ["Cost", `${usd(s.costNano)} in ${seconds(s.elapsedMs)}`],
  ];
  $("#answer-facts").replaceChildren(...facts.flatMap(([term, value]) => [el("dt", {}, term), el("dd", {}, ...[value].flat())]));
}

// ---------------------------------------------------------------------------
// Playing a tape.

async function replay(tape, { speed = 0, onServed = null } = {}) {
  await connectRouter();
  const stop = onRouterEvent((msg) => {
    if (msg.type === "served" && msg.kind === "llm") onServed?.(msg);
  });
  try {
    const result = await runSession({ mode: "replay", tape, speed });
    return { result, check: await verifyReplay(tape, result) };
  } finally {
    stop();
  }
}

async function play() {
  if (busy || !current) return;
  const tape = current.tape;
  const speed = Number($("#speed").value);
  const verify = $("#verify");
  const modelCalls = tape.entries.filter((e) => e.kind === "llm").length;
  let served = 0;
  const progress = el("span", {}, `Replaying from the tape: 0 of ${modelCalls} model calls answered`);
  verify.dataset.state = "playing";
  verify.replaceChildren(progress);
  for (const { node } of view.nodes.values()) node.classList.remove("is-hit");
  paint(-1);
  setBusy(true, $("#play"), "Playing");

  let frame = 0;
  const started = performance.now();
  const tick = () => {
    paint((performance.now() - started) * speed);
    frame = requestAnimationFrame(tick);
  };
  if (speed > 0) frame = requestAnimationFrame(tick);

  try {
    const { result, check } = await replay(tape, {
      speed,
      onServed: (msg) => {
        served += 1;
        const row = view.rows.find((r) => r.entryId === msg.entryId);
        if (row) view.nodes.get(row).node.classList.add("is-hit");
        progress.textContent = `Replaying from the tape: ${served} of ${modelCalls} model calls answered`;
      },
    });
    cancelAnimationFrame(frame);
    paint(Infinity);
    showCheck(check, result, tape, modelCalls);
    renderAnswer(result.answer, { replayed: true });
  } catch (error) {
    verify.dataset.state = "error";
    verify.replaceChildren(el("span", { class: "bad" }, "The replay could not run. " + (error?.message || error)));
  } finally {
    cancelAnimationFrame(frame);
    setBusy(false, $("#play"));
  }
}

function showCheck(check, result, tape, modelCalls) {
  const same = check.stable && check.answerMatches && check.misses === 0 && check.unusedModelCalls === 0 && !result.error;
  const served = result.served.filter((s) => s.hit && s.kind === "llm").length;
  const verify = $("#verify");
  verify.dataset.state = same ? "same" : "differs";
  verify.dataset.digest = check.digest;
  // Measured from the router's own log of this replay, not assumed.
  const liveModelCalls = result.served.filter((s) => s.kind === "llm" && s.live).length;
  const facts = el("div", { class: "facts" },
    el("strong", { class: same ? "ok" : "bad" }, same ? "✓ Same run as the recording" : "✗ This replay differs from the recording"),
    el("span", {}, "Digest ", el("code", { title: check.digest }, short(check.digest)), check.stable ? " matches the tape" : `, the tape has ${short(tape.transcript.digest)}`),
    el("span", {}, `${served} of ${modelCalls} model calls from the tape`),
    el("span", {}, check.misses ? `${count(check.misses, "request")} not on the tape` : "Nothing missing from the tape"),
    el("span", {}, `${count(liveModelCalls, "live model call")}`));
  verify.replaceChildren(facts);
  if (check.missed.length) verify.append(el("p", { class: "bad" }, "Not on the tape: " + check.missed.slice(0, 3).join(", ")));
}

// ---------------------------------------------------------------------------
// Diff.

const NUMBERS = [
  ["Model calls", "modelCalls", String],
  ["Partner calls", "partnerCalls", String],
  ["Agent invocations", "agentCalls", String],
  ["Prompt tokens", "promptTokens", tokens],
  ["Completion tokens", "completionTokens", tokens],
  ["Cost", "costNano", formatUsd],
  ["Time", "elapsedMs", seconds],
];

function renderDiffBars(a, b) {
  const host = $("#diff-bars");
  if (!host) return;
  const maxMs = Math.max(1, a.tape.summary?.elapsedMs || 0, b.tape.summary?.elapsedMs || 0);
  const colorOf = (r) => r.kind === "model_call" ? "var(--model)" : r.kind === "remote_call" || r.kind === "remote_fetch" ? "var(--partner)" : /^Skipped/.test(r.result || "") ? "var(--limit)" : "var(--local)";
  const rowFor = (prefix, entry) => {
    const rows = rowsOf(entry.tape.timeline || []);
    const segs = rows.map((r) => {
      const left = Math.min(98, (r.startMs / maxMs) * 100);
      const width = Math.max(1.2, ((Math.max(r.endMs, r.startMs + 40) - r.startMs) / maxMs) * 100);
      return el("span", {
        class: "diff-bar-seg",
        style: `left:${left.toFixed(2)}%;width:${Math.min(100 - left, width).toFixed(2)}%;background:${colorOf(r)}`,
        title: `${r.kind}: ${r.label || ""}`,
      });
    });
    return el("div", { class: "diff-bar-row" },
      el("span", { class: "diff-bar-label" }, `${prefix}: ${entry.label}`),
      el("div", { class: "diff-bar-track" }, ...segs),
      el("span", { class: "diff-bar-time" }, seconds(entry.tape.summary?.elapsedMs || 0)));
  };
  host.replaceChildren(rowFor("Before", a), rowFor("After", b));
}

function renderDiff() {
  const a = byId($("#diff-a").value);
  const b = byId($("#diff-b").value);
  if (!a || !b) return;
  renderDiffBars(a, b);
  const d = diffTapes(a.tape, b.tape);
  $("#diff-numbers tbody").replaceChildren(...NUMBERS.map(([label, key, format]) => {
    const n = d.numbers[key];
    const change = n.delta === 0 ? "same" : (n.delta > 0 ? "+" : "−") + format(Math.abs(n.delta));
    return el("tr", {}, el("th", { scope: "row" }, label), el("td", {}, format(n.a)), el("td", {}, format(n.b)), el("td", {}, change));
  }));
  $("#diff-changes").replaceChildren(...describeDiff(d).map((line) =>
    el("li", { class: /limit hit/i.test(line) ? "is-limit" : "" }, line)));
  // A word-by-word diff only reads well when the answers share most words.
  const words = $("#diff-words");
  const overlap = wordOverlap(d.answer.words);
  if (!d.answer.changed) {
    words.replaceChildren(el("h3", {}, "Answer"), el("p", {}, "Both tapes have the same answer, word for word."));
  } else if (overlap >= 0.5) {
    words.replaceChildren(el("h3", {}, "Answer, word by word"), el("p", {}, ...d.answer.words.flatMap((w, i) => [
      i ? " " : "",
      w.op === "add" ? el("ins", {}, w.text) : w.op === "del" ? el("del", {}, w.text) : w.text,
    ])));
  } else {
    words.replaceChildren(
      el("h3", {}, "The two answers"),
      el("p", { class: "note" }, `Only ${Math.round(overlap * 100)}% of their words line up in order, too few for a word-by-word diff.`),
      el("div", { class: "side" },
        el("div", {}, el("h4", {}, "Before"), el("p", {}, rebase(d.answer.a ?? "(no answer)", DECK))),
        el("div", {}, el("h4", {}, "After"), el("p", { class: isPartial(d.answer.b) ? "is-partial" : "" }, rebase(d.answer.b ?? "(no answer)", DECK)))));
  }
  const differ = d.transcript.added + d.transcript.removed;
  $("#diff-lines summary").textContent = differ === 0 ? "The transcripts are the same, line for line"
    : differ === 1 ? "Show the one transcript line that differs" : `Show the ${differ} transcript lines that differ`;
  $("#diff-lines pre").replaceChildren(...d.transcript.ops.map((o) =>
    el("span", { class: o.op === "same" ? "" : o.op }, (o.op === "add" ? "+ " : o.op === "del" ? "− " : "  ") + o.text)));
}

// ---------------------------------------------------------------------------
// Trace Doctor.

function renderDoctor() {
  const t = byId($("#doctor-tape").value);
  if (!t) return;
  const d = diagnoseTape(t.tape);
  $("#doctor-verdict").textContent = d.verdict + (d.partial ? " The answer says it is partial." : "");
  $("#doctor-usage").replaceChildren(
    el("li", {}, el("b", {}, `${d.usage.partnerCalls} of ${LIMITS.partnerCalls}`), " partner calls"),
    el("li", {}, el("b", {}, `${d.usage.agentCalls} of ${LIMITS.agentInvocations}`), " agent invocations"),
    el("li", {}, el("b", {}, `${seconds(d.usage.elapsedMs)} of ${LIMITS.deadlineMs / 1000} s`), " time"));
  const hits = d.hits.map((hit) => el("li", {},
    el("h3", {}, hit.limit),
    el("p", {}, "The runtime said ", el("q", {}, hit.signature), ` after ${seconds(hit.atMs)}`,
      hit.what ? `, when the network called ${pretty(String(hit.what).split("/").filter(Boolean).pop())}.` : "."),
    el("p", {}, hit.why),
    el("p", {}, el("b", {}, "Change: "), hit.fix)));
  const close = d.close.map((line) => el("li", {}, el("h3", {}, "Close to a limit"), el("p", {}, line)));
  $("#doctor-hits").replaceChildren(...(hits.length || close.length
    ? [...hits, ...close]
    : [el("li", {}, el("h3", {}, "Nothing to fix"), el("p", {}, "Partner calls, agent invocations and time all stayed well under the runtime's limits."))]));
}

async function playDoctor() {
  const doctor = tapes.find((t) => t.label === "Trace Doctor");
  if (busy || !doctor) return;
  const out = $("#doctor-out");
  out.textContent = "Replaying the Trace Doctor from its tape…";
  setBusy(true, $("#doctor-play"), "Replaying");
  try {
    const { result, check } = await replay(doctor.tape, { speed: 4 });
    out.textContent = rebase(result.answer ?? result.error ?? "", DECK);
    out.dataset.state = check.stable ? "same" : "differs";
  } catch (error) {
    out.textContent = "The replay could not run. " + (error?.message || error);
  } finally {
    setBusy(false, $("#doctor-play"));
  }
}

// ---------------------------------------------------------------------------
// Recording.

function recordStatus(text, isError = false) {
  const status = $("#rec-status");
  status.textContent = text;
  status.classList.toggle("is-error", isError);
}

// The key goes to the router the chosen network's manifest names; say which.
// Read only once the visitor starts on the form: viewing and replaying tapes
// never touches a network's site.
const isCustomSite = () => $("#rec-site").value === "__custom__";
const currentRecMode = () => document.querySelector('input[name="rec-mode"]:checked')?.value || "record";

function resolveRouterOverride() {
  const sel = $("#rec-router")?.value || "";
  if (sel === "__custom_router__") return ($("#rec-router-url")?.value || "").trim();
  return sel;
}

function syncRecMode() {
  const swap = currentRecMode() === "swap";
  $("#rec-live-fields").hidden = swap;
  $("#rec-swap-fields").hidden = !swap;
  $("#rec-go").textContent = swap ? "Run frozen-partner model swap" : "Record the session";
  $("#rec-go").dataset.label = $("#rec-go").textContent;
  showRouterHost();
}

function syncRouterMode() {
  const customRouter = $("#rec-router")?.value === "__custom_router__";
  $("#rec-router-custom-wrap").hidden = !customRouter;
  if ($("#rec-router")?.value.includes("otari") && !$("#rec-model").value.trim()) {
    $("#rec-model").placeholder = "e.g. openai:gpt-4o-mini or anthropic:claude-3-5-haiku";
  }
  showRouterHost();
}

function syncSiteMode() {
  const custom = isCustomSite();
  $("#rec-url-wrap").hidden = !custom;
  if (!custom) fillQuery();
}

function resolveTargetSite() {
  if (!isCustomSite()) return { base: new URL($("#rec-site").value, DECK.base).href, custom: false, host: DECK.host };
  const info = normalizeSiteUrl($("#rec-url").value);
  return { base: info.base, custom: true, host: info.host };
}

const manifestCache = new Map();
async function inspectSiteManifest(siteBase) {
  if (!manifestCache.has(siteBase)) {
    const response = await fetch(new URL("agent-manifest.json", siteBase));
    if (!response.ok) throw new Error(`HTTP ${response.status} reading agent-manifest.json`);
    const manifest = await response.json();
    const router = manifest?.llm_router;
    const routerUrl = router?.byok_router || router?.base_url || "";
    if (!routerUrl) throw new Error("Manifest has no llm_router.byok_router or base_url.");
    const host = new URL(routerUrl).host;
    const first = Array.isArray(manifest.networks) ? manifest.networks[0] : null;
    const name = first?.name || manifest.brand || new URL(siteBase).host;
    const sampleQuery = Array.isArray(first?.sample_queries) ? first.sample_queries[0] || "" : "";
    manifestCache.set(siteBase, { host, name, brand: manifest.brand || "", sampleQuery });
  }
  return manifestCache.get(siteBase);
}

async function showRouterHost({ explicit = false } = {}) {
  const hint = $("#rec-key-hint");
  if (isCustomSite()) {
    const raw = $("#rec-url").value.trim();
    if (!raw) {
      hint.textContent = "Enter a public agentic website URL (profile 0.3, CORS open) and click Check site.";
      return;
    }
    let info;
    try {
      info = normalizeSiteUrl(raw);
    } catch (error) {
      hint.textContent = error.message;
      if (explicit) recordStatus(error.message, true);
      return;
    }
    try {
      const meta = await inspectSiteManifest(info.base);
      const label = meta.brand && meta.brand !== meta.name ? `${meta.brand} (${meta.name})` : meta.name;
      hint.textContent = `Found ${label} · key sent only to ${meta.host}, named in its manifest.`;
      if (meta.sampleQuery && !$("#rec-query").dataset.edited) $("#rec-query").value = meta.sampleQuery;
      if (explicit) recordStatus(`Ready to record ${label} at ${info.host}.`);
    } catch (error) {
      const msg = `Could not read ${info.manifestUrl} (${error.message}). Check that the site publishes agent-manifest.json with CORS enabled.`;
      hint.textContent = msg;
      if (explicit) recordStatus(msg, true);
    }
    return;
  }
  const site = $("#rec-site").value;
  try {
    const meta = await inspectSiteManifest(new URL(site, DECK.base).href);
    hint.textContent = `Sent only to ${meta.host}, the router this network’s manifest names.`;
  } catch {
    hint.textContent = "Sent only to the router named in the network’s manifest.";
  }
}

function fillQuery() {
  const site = "{site}/" + $("#rec-site").value;
  const sample = tapes.find((t) => t.tape.session.site === site);
  if (sample && !$("#rec-query").dataset.edited) $("#rec-query").value = sample.tape.session.query;
}

async function record(event) {
  event.preventDefault();
  if (busy) return;
  const mode = currentRecMode();
  const keyBox = $("#rec-key");
  const key = keyBox.value.trim();
  const routerOverride = resolveRouterOverride();
  const modelOverride = ($("#rec-model")?.value || "").trim();
  if (!key) return recordStatus("This run needs your router key. Replaying a tape does not.", true);

  let site = "";
  let query = "";
  let target = null;
  let baseEntry = null;
  if (mode === "swap") {
    baseEntry = byId($("#swap-base")?.value);
    if (!baseEntry) return recordStatus("Choose a base tape to freeze partners from.", true);
  } else {
    query = $("#rec-query").value.trim();
    try {
      target = resolveTargetSite();
    } catch (error) {
      return recordStatus(error.message, true);
    }
    if (!query) return recordStatus("Write a question for the network first.", true);
    site = target.base;
  }

  recorded = null;
  $("#rec-download").hidden = true;
  setBusy(true, $("#rec-go"), mode === "swap" ? "Swapping model" : "Recording");
  try {
    await connectRouter();
    recordStatus(mode === "swap"
      ? "Partner files frozen from tape — sending only LLM calls to your router."
      : "Recording: the network is running live with your key.");
    const result = await runSession({
      mode,
      site,
      query,
      tape: baseEntry?.tape || null,
      key,
      routerOverride,
      modelOverride,
    });
    keyBox.value = "";
    if (result.error) throw new Error("The run failed, so no tape was made: " + result.error);
    const model = modelOverride || result.entries.find((e) => e.kind === "llm")?.request?.model || "";
    const tape = await makeTape(result, {
      title: mode === "swap" ? `${baseEntry.label} · swap (${model || "router"})` : "",
      model,
      router: routerOverride,
      sourceUrl: baseEntry?.tape?.session?.sourceUrl || (target?.custom ? target.base : ""),
      swappedFrom: baseEntry ? (baseEntry.tape.transcript?.digest || "") : "",
    });
    assertClean(tape, [key]);
    recordStatus("Checking the new tape: replaying it with no key.");
    const { check } = await replay(tape);
    if (!(check.stable && check.answerMatches && check.misses === 0 && check.unusedModelCalls === 0)) {
      throw new Error(`The tape did not replay to the same run (${count(check.misses, "request")} missed), so it was not kept. Try again.`);
    }
    recorded = tape;
    setBusy(false, $("#rec-go"));
    const label = mode === "swap"
      ? `Swap · ${(model || "new model").split("/").pop()}`.slice(0, 32)
      : target.custom
        ? `${target.host} · ${tape.session.network || "site"}`.slice(0, 32)
        : "Your recording";
    const entry = addTape(tape, label);
    select(entry.id);
    if (mode === "swap" && baseEntry) {
      $("#diff-a").value = baseEntry.id;
      $("#diff-b").value = entry.id;
      renderDiff();
      recordStatus(`Swapped & verified offline (${count(tape.summary.modelCalls, "model call")}, ${usd(tape.summary.costNano)}). Diff is ready above.`);
      scrollToId("diff");
    } else {
      recordStatus(`Recorded and checked: ${count(tape.summary.modelCalls, "model call")}, ${usd(tape.summary.costNano)}. It is loaded in the player.`);
    }
    $("#rec-download").hidden = false;
  } catch (error) {
    recordStatus(error?.message || String(error), true);
  } finally {
    keyBox.value = "";
    if (busy) setBusy(false, $("#rec-go"));
  }
}

function download() {
  if (!recorded) return;
  const blob = new Blob([JSON.stringify(recorded, null, 2) + "\n"], { type: "application/json" });
  const link = el("a", { href: URL.createObjectURL(blob), download: `${recorded.session.network || "session"}-${recorded.session.recordedOn}.tape.json` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

async function parseTapeFile(file) {
  let tape;
  try {
    tape = JSON.parse(await file.text());
  } catch {
    return { errors: ["This file is not JSON, so it is not a tape."] };
  }
  const check = checkTape(tape);
  if (!check.ok) return { errors: check.errors.slice(0, 6) };
  if (findSecrets(JSON.stringify(tape)).length) {
    return { errors: ["This tape contains something that looks like a key, so it was not opened."] };
  }
  const label = file.name.replace(/(\.tape)?\.json$/i, "").slice(0, 28) || "Opened tape";
  return { tape, label };
}

async function openFile(event) {
  const file = event.target.files?.[0];
  const errors = $("#open-errors");
  errors.replaceChildren();
  $("#open-name").textContent = file ? file.name : "No file chosen";
  if (!file) return;
  const parsed = await parseTapeFile(file);
  if (parsed.errors) {
    errors.append(...parsed.errors.map((line) => el("li", {}, line)));
    return;
  }
  const entry = addTape(parsed.tape, parsed.label);
  select(entry.id);
  scrollToId("player");
}

async function openDiffFile(slot, event) {
  const file = event.target.files?.[0];
  const errNode = $("#diff-file-error");
  errNode.hidden = true;
  errNode.textContent = "";
  if (!file) return;
  const parsed = await parseTapeFile(file);
  event.target.value = "";
  if (parsed.errors) {
    errNode.textContent = parsed.errors[0];
    errNode.classList.add("is-error");
    errNode.hidden = false;
    return;
  }
  const entry = addTape(parsed.tape, parsed.label);
  $(slot === "a" ? "#diff-a" : "#diff-b").value = entry.id;
  renderDiff();
}

// ---------------------------------------------------------------------------
// Start.

async function start() {
  for (const node of [$("#play"), $("#hero-play"), $("#doctor-play"), $("#rec-go")]) node.dataset.session = "";
  $("#play").addEventListener("click", play);
  $("#hero-play").addEventListener("click", () => {
    if (tapes[0]) select(tapes[0].id);
    scrollToId("player");
    play();
  });
  $("#doctor-play").addEventListener("click", playDoctor);
  $("#diff-a").addEventListener("change", renderDiff);
  $("#diff-b").addEventListener("change", renderDiff);
  $("#doctor-tape").addEventListener("change", renderDoctor);
  $("#rec-site").addEventListener("change", () => { syncSiteMode(); showRouterHost(); });
  for (const r of document.querySelectorAll('input[name="rec-mode"]')) r.addEventListener("change", syncRecMode);
  $("#rec-router")?.addEventListener("change", syncRouterMode);
  $("#copy-link")?.addEventListener("click", () => copyShareUrl(current?.slug || "", $("#copy-link")));
  $("#preset-garden")?.addEventListener("click", () => {
    const a = tapes.find((t) => t.slug === "garden");
    const b = tapes.find((t) => t.slug === "garden-v2");
    if (a && b) { $("#diff-a").value = a.id; $("#diff-b").value = b.id; renderDiff(); }
  });
  $("#preset-swap")?.addEventListener("click", () => {
    const a = tapes.find((t) => t.slug === "deadline-desk");
    const b = tapes.find((t) => t.slug === "deadline-desk-swap");
    if (a && b) { $("#diff-a").value = a.id; $("#diff-b").value = b.id; renderDiff(); }
  });
  $("#rec-probe").addEventListener("click", () => showRouterHost({ explicit: true }));
  $("#rec-url").addEventListener("change", () => showRouterHost());
  $("#rec-query").addEventListener("input", (e) => { e.target.dataset.edited = "1"; });
  $("#record-form").addEventListener("submit", record);
  $("#rec-download").addEventListener("click", download);
  $("#open-file").addEventListener("change", openFile);
  $("#diff-open-a").addEventListener("change", (e) => openDiffFile("a", e));
  $("#diff-open-b").addEventListener("change", (e) => openDiffFile("b", e));
  for (const link of document.querySelectorAll("#mobile-nav a")) {
    link.addEventListener("click", () => { $("#mobile-nav").open = false; });
  }

  // Register the router early, so the first Play does not wait for it.
  connectRouter().catch((error) => {
    $("#verify").replaceChildren(el("span", { class: "bad" }, error.message));
    $("#play").disabled = true;
  });

  try {
    const loaded = await Promise.all(SAMPLES.map(async ({ slug, file, label }) => {
      const res = await fetch(file);
      if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
      return { tape: await res.json(), label, slug };
    }));
    for (const { tape, label, slug } of loaded) addTape(tape, label, slug);
  } catch (error) {
    $("#tape-title").textContent = "The sample tapes could not load";
    $("#verify").replaceChildren(el("span", { class: "bad" }, String(error.message || error)));
    return;
  }
  renderHall();
  select(tapes[0].id);
  $("#diff-a").value = tapes[0].id;
  $("#diff-b").value = tapes[1].id;
  $("#doctor-tape").value = tapes[1].id;
  if ($("#swap-base")) $("#swap-base").value = (tapes.find((t) => t.slug === "deadline-desk") || tapes[0]).id;
  renderDiff();
  renderDoctor();
  const paramTape = new URLSearchParams(location.search).get("tape");
  if (paramTape) {
    const bySlug = tapes.find((t) => t.slug === paramTape);
    if (bySlug) {
      select(bySlug.id);
    } else {
      const hallMatch = HALL.find((h) => h.slug === paramTape);
      if (hallMatch) {
        ensureHallTape(hallMatch).then((entry) => select(entry.id)).catch(() => {});
      } else if (/^https:\/\//.test(paramTape)) {
        fetch(paramTape).then((r) => r.ok ? r.json() : null).then((doc) => {
          if (doc && checkTape(doc).ok && !findSecrets(JSON.stringify(doc)).length) {
            const entry = addTape(doc, doc.title?.slice(0, 28) || "Shared tape");
            select(entry.id);
          }
        }).catch(() => {});
      }
    }
  }
  const doctor = tapes.find((t) => t.label === "Trace Doctor");
  $("#doctor-question").textContent = doctor ? `“${doctor.tape.session.query}”` : "";
  fillQuery();
  $("#rec-key").addEventListener("focus", showRouterHost);
  document.documentElement.dataset.deck = "ready";
}

start();
