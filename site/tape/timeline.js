// timeline.js — the waterfall data: spans of a run, joined with the recorded
// exchanges that answered them. Pure functions, so tests can check them.

import { usageOf, siteOf } from "./core.js";

// Spans that tell the story of a run. The rest (compile steps, presentation
// bookkeeping) stays in the transcript but not in the waterfall.
const SHOWN = new Set(["agent", "model_call", "tool", "remote_fetch", "remote_call"]);

export function depthOf(span, byId) {
  let depth = 0;
  let parent = byId.get(span.parent);
  while (parent) {
    if (SHOWN.has(parent.kind)) depth += 1;
    parent = byId.get(parent.parent);
  }
  return depth;
}

// The partner a span runs for: the network of its nearest remote_call ancestor.
export function partnerOf(span, byId) {
  let node = span;
  while (node) {
    if (node.kind === "remote_call" || node.kind === "remote_fetch") return node.network || node.site || "partner";
    node = byId.get(node.parent);
  }
  return "";
}

function sameTools(entry, toolNames) {
  const asked = (entry.request?.tools || []).map((t) => t.function?.name || t.name).filter(Boolean).sort();
  return JSON.stringify(asked) === JSON.stringify([...(toolNames || [])].sort());
}

// Give each model_call span the recorded exchange that answered it: the closest
// in time among calls that offered the same tools. Exact keys decide replay;
// this join only labels the waterfall.
export function joinEntries(spans, entries) {
  const unused = new Set(entries.filter((e) => e.kind === "llm").map((e) => e.id));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const calls = spans.filter((s) => s.kind === "model_call").sort((a, b) => a.startMs - b.startMs);
  for (const span of calls) {
    let best = null;
    for (const id of unused) {
      const entry = byId.get(id);
      if (!sameTools(entry, span.toolNames)) continue;
      const gap = Math.abs(entry.startMs - span.startMs);
      if (!best || gap < best.gap) best = { id, gap };
    }
    if (!best) continue;
    unused.delete(best.id);
    const usage = usageOf(byId.get(best.id));
    span.entryId = best.id;
    if (usage) {
      span.promptTokens = usage.promptTokens;
      span.completionTokens = usage.completionTokens;
      span.costNano = usage.costNano;
    }
  }
  for (const span of spans) {
    if (span.kind !== "remote_fetch" || !span.site) continue;
    span.fileIds = entries.filter((e) => e.kind === "get" && siteOf(e.url) === span.site).map((e) => e.id);
  }
  return spans;
}

// Rows for the waterfall, in tree order.
export function rowsOf(timeline) {
  const byId = new Map(timeline.map((s) => [s.id, s]));
  const children = new Map();
  for (const span of timeline) {
    const key = byId.has(span.parent) ? span.parent : null;
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(span);
  }
  const rows = [];
  const walk = (parentId) => {
    for (const span of children.get(parentId) || []) {
      if (SHOWN.has(span.kind) && !span.note) {
        rows.push({ ...span, depth: depthOf(span, byId), partner: partnerOf(span, byId) });
      }
      walk(span.id);
    }
  };
  walk(null);
  return rows;
}
