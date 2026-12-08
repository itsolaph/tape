// doctor.js — the Trace Doctor's rules, without a model.
//
// The runtime stops a visitor message at fixed limits (MVP profile 0.3) and says
// so in one sentence. These rules match those sentences, and the shape of a run
// that came close, and say what to change. The Trace Doctor agent network uses
// the same rules as its knowledge, so the free check and the agent agree.

import { LIMITS } from "./core.js";

export const RULES = [
  {
    id: "partner-calls",
    says: "the per-query limit of 4 third-party calls was reached",
    limit: `${LIMITS.partnerCalls} partner calls per message`,
    signature: /per-query limit of (\d+) third-party calls/i,
    why: "The message had already made the most partner (third-party) calls one message may make. Every later partner call is skipped.",
    fix: "Call fewer partners per message: drop a partner that adds little, merge two partner questions into one, or answer part of the request locally.",
  },
  {
    id: "one-call-per-partner",
    says: "that network was already consulted for this query",
    limit: `${LIMITS.callsPerPartner} call per partner per message`,
    signature: /already consulted for this query/i,
    why: "The network called the same partner a second time in one message. Only the first call runs; the second is skipped.",
    fix: "Ask that partner once, with every part of the question in the one request (for example both days instead of one call per day).",
  },
  {
    id: "agent-invocations",
    says: "the per-query limit of 24 agent invocations was reached",
    limit: `${LIMITS.agentInvocations} agent invocations per message`,
    signature: /per-query limit of (\d+) agent invocations/i,
    why: "Local and partner agents together were invoked the most times one message allows. Later agents are skipped.",
    fix: "Cut agent hops: let one agent answer several sub-questions, lower max_steps, or stop an agent from calling a tool in a loop.",
  },
  {
    id: "deadline",
    says: "the 90-second query deadline was reached (or: the composition deadline was reached)",
    limit: `${LIMITS.deadlineMs / 1000} seconds per message`,
    signature: /(90-second query deadline|composition deadline) was reached/i,
    why: "The message ran past its time budget. Calls that start after the deadline are skipped. Time on a consent card does not count.",
    fix: "Run partner calls in parallel in one step instead of one after another, use a faster model, or give slow partners a narrower question.",
  },
  {
    id: "depth",
    says: "composition depth limit (5) exceeded",
    limit: `call chains at most ${LIMITS.depth} networks deep`,
    signature: /composition depth limit/i,
    why: "A partner called a partner that called a partner, deeper than the runtime allows.",
    fix: "Flatten the chain: call the deep partner directly from the first network, or let a middle network answer from its own data.",
  },
  {
    id: "cycle",
    says: "composition cycle detected (or: that network is already in this request's call chain)",
    limit: "no network twice in one call chain",
    signature: /(composition cycle detected|already in this request's call chain|already visited in this request)/i,
    why: "A network was asked to call a network that was already working on this message, which would loop.",
    fix: "Remove the reference back to the caller, or pass the caller's facts down in the request instead of calling it back.",
  },
];

// Match one line of text, such as a "Skipped …" tool result or an error.
export function diagnoseText(text) {
  const found = [];
  for (const rule of RULES) {
    const match = String(text || "").match(rule.signature);
    if (match) found.push({ rule: rule.id, limit: rule.limit, signature: match[0], why: rule.why, fix: rule.fix });
  }
  return found;
}

// Read a tape: the limits it hit, with the call that hit each one, and the
// limits it came close to.
export function diagnoseTape(tape) {
  const timeline = tape?.timeline || [];
  const hits = [];
  for (const span of timeline) {
    if (!span.note || !/^composition_(limit|skip)$/.test(span.kind)) continue;
    const text = span.reason || span.label || "";
    const [match] = diagnoseText(text);
    hits.push({
      rule: match?.rule || "unknown",
      limit: match?.limit || "a limit this check does not know",
      signature: match?.signature || text,
      what: span.target || span.agent || "",
      atMs: span.startMs,
      why: match?.why || "The runtime stopped a call for a reason this check does not know.",
      fix: match?.fix || "Ask the Trace Doctor agent with the full line.",
    });
  }
  const partnerCalls = timeline.filter((s) => s.kind === "remote_call").length;
  const agentCalls = timeline.filter((s) => s.kind === "agent").length;
  const elapsedMs = tape?.stats?.runMs ?? timeline.reduce((max, s) => Math.max(max, s.endMs || 0), 0);
  const close = [];
  if (partnerCalls >= LIMITS.partnerCalls - 1) close.push(`${partnerCalls} of ${LIMITS.partnerCalls} partner calls used`);
  if (agentCalls >= LIMITS.agentInvocations - 4) close.push(`${agentCalls} of ${LIMITS.agentInvocations} agent invocations used`);
  if (elapsedMs >= LIMITS.deadlineMs * 0.66) close.push(`${Math.round(elapsedMs / 1000)} s of the ${LIMITS.deadlineMs / 1000} s budget used`);
  const partial = typeof tape?.answer === "string" && /\bpartial answer\b/i.test(tape.answer);
  return {
    hits,
    close,
    partial,
    usage: { partnerCalls, agentCalls, elapsedMs },
    verdict: hits.length
      // A limit turns one call into a "Skipped" result and the run goes on.
      ? `${hits.length === 1 ? "A limit skipped a call" : `Limits skipped ${hits.length} calls`}: ${[...new Set(hits.map((h) => h.limit))].join("; ")}.`
      : close.length
        ? "No limit was hit, but the run came close."
        : "No limit was hit.",
  };
}

// The question to send the Trace Doctor agent about a tape: its first hit, in
// the words the runtime used.
export function doctorQuestion(tape) {
  const { hits } = diagnoseTape(tape);
  if (!hits.length) return "";
  const hit = hits[0];
  return `My run says: Skipped ${hit.what || "a call"}: ${hit.signature}. Why, and how do I fix it?`;
}
