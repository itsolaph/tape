// diff.js — what changed between two tapes of the same question.
// Pure functions: the deck and the tests use the same code.

import { summarize, formatUsd } from "./core.js";
import { diagnoseTape } from "./doctor.js";

// Longest common subsequence over lines. Returns ops in order:
// { op: "same" | "del" | "add", text }. del = only in A, add = only in B.
export function diffLines(a, b) {
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ op: "same", text: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      ops.push({ op: "del", text: a[i++] });
    } else {
      ops.push({ op: "add", text: b[j++] });
    }
  }
  while (i < n) ops.push({ op: "del", text: a[i++] });
  while (j < m) ops.push({ op: "add", text: b[j++] });
  return ops;
}

// Word-level diff for answers.
// Words only: matching the spaces between words would glue unrelated words
// together in the output. The caller puts one space between the words.
export function diffWords(a, b) {
  const split = (text) => String(text ?? "").split(/\s+/).filter((w) => w !== "");
  return diffLines(split(a), split(b));
}

// The share of words two answers have in common, from 0 to 1.
export function wordOverlap(words) {
  const same = words.filter((w) => w.op === "same").length;
  const a = words.filter((w) => w.op !== "add").length;
  const b = words.filter((w) => w.op !== "del").length;
  return Math.max(a, b) ? same / Math.max(a, b) : 1;
}

function delta(a, b) {
  if (a === null || b === null) return { a, b, delta: null };
  return { a, b, delta: b - a };
}

export function diffTapes(a, b) {
  const sa = a.summary || summarize(a);
  const sb = b.summary || summarize(b);
  const lines = diffLines(a.transcript?.lines || [], b.transcript?.lines || []);
  const da = diagnoseTape(a);
  const db = diagnoseTape(b);
  const added = sb.partners.filter((p) => !sa.partners.includes(p));
  const removed = sa.partners.filter((p) => !sb.partners.includes(p));
  return {
    sameQuestion: a.session?.query === b.session?.query,
    sameRun: a.transcript?.digest === b.transcript?.digest,
    numbers: {
      modelCalls: delta(sa.modelCalls, sb.modelCalls),
      partnerCalls: delta(da.usage.partnerCalls, db.usage.partnerCalls),
      agentCalls: delta(da.usage.agentCalls, db.usage.agentCalls),
      promptTokens: delta(sa.promptTokens, sb.promptTokens),
      completionTokens: delta(sa.completionTokens, sb.completionTokens),
      costNano: delta(sa.costNano, sb.costNano),
      elapsedMs: delta(sa.elapsedMs, sb.elapsedMs),
    },
    partners: { added, removed, a: sa.partners, b: sb.partners },
    limits: { a: da, b: db, newHits: db.hits.filter((h) => !da.hits.some((x) => x.rule === h.rule)) },
    answer: { a: a.answer, b: b.answer, changed: a.answer !== b.answer, words: diffWords(a.answer, b.answer) },
    transcript: {
      ops: lines,
      added: lines.filter((l) => l.op === "add").length,
      removed: lines.filter((l) => l.op === "del").length,
    },
  };
}

// The diff as a few plain sentences, for the deck and for a pull request.
export function describeDiff(d) {
  const out = [];
  if (!d.sameQuestion) out.push("The tapes answer different questions, so read the diff with care.");
  if (d.sameRun) {
    out.push("Same run: both tapes have the same transcript digest.");
    return out;
  }
  const n = d.numbers;
  const sign = (x) => (x > 0 ? `+${x}` : `${x}`);
  out.push(`Model calls ${n.modelCalls.a} → ${n.modelCalls.b} (${sign(n.modelCalls.delta)}), partner calls ${n.partnerCalls.a} → ${n.partnerCalls.b}, agent invocations ${n.agentCalls.a} → ${n.agentCalls.b}.`);
  if (n.costNano.delta !== null) out.push(`Cost ${formatUsd(n.costNano.a)} → ${formatUsd(n.costNano.b)}.`);
  if (d.partners.added.length) out.push(`New partners: ${d.partners.added.join(", ")}.`);
  if (d.partners.removed.length) out.push(`Partners no longer called: ${d.partners.removed.join(", ")}.`);
  for (const hit of d.limits.newHits) out.push(`New limit hit: ${hit.limit} ("${hit.signature}").`);
  if (d.answer.changed) out.push(d.limits.b.partial ? "The answer changed and is now labelled partial." : "The answer changed.");
  out.push(`Transcript: ${d.transcript.added} lines only in After, ${d.transcript.removed} only in Before.`);
  return out;
}
