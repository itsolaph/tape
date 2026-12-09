#!/usr/bin/env node
// tape-cli.mjs — compare, diagnose, and validate .tape.json files from the terminal or CI.
//
// Usage:
//   tape diff <before.tape.json> <after.tape.json> [--markdown | --json] [--fail-on-limit]
//   tape doctor <file.tape.json> [--json]
//   tape check <file.tape.json> [more...]

import { readFileSync } from "node:fs";
import { checkTape, findSecrets, formatUsd, LIMITS } from "../site/tape/core.js";
import { diffTapes, describeDiff } from "../site/tape/diff.js";
import { diagnoseTape } from "../site/tape/doctor.js";

function loadTape(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`Could not read ${path}: ${err.message}`);
  }
  let tape;
  try {
    tape = JSON.parse(raw);
  } catch {
    throw new Error(`${path} is not valid JSON.`);
  }
  const check = checkTape(tape);
  if (!check.ok) throw new Error(`${path} is not a valid tape/1 file: ${check.errors.slice(0, 3).join("; ")}`);
  const secrets = findSecrets(raw);
  if (secrets.length) throw new Error(`${path} contains something that looks like a credential (${secrets.join(", ")}).`);
  return tape;
}

const sec = (ms) => (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + " s";
const deltaFmt = (n, fmt) => (n.delta === 0 ? "same" : (n.delta > 0 ? "+" : "-") + fmt(Math.abs(n.delta)));

function cmdCheck(files) {
  if (!files.length) return usage("check requires at least one file.");
  let failed = 0;
  for (const file of files) {
    try {
      const tape = loadTape(file);
      const calls = tape.entries.filter((e) => e.kind === "llm").length;
      console.log(`ok    ${file} (${tape.session.network}, ${calls} model calls, digest ${tape.transcript?.digest?.slice(0, 12) || "none"})`);
    } catch (err) {
      failed++;
      console.error(`FAIL  ${err.message}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

function cmdDoctor(args) {
  const json = args.includes("--json");
  const files = args.filter((a) => !a.startsWith("--"));
  if (files.length !== 1) return usage("doctor requires one tape file.");
  const tape = loadTape(files[0]);
  const d = diagnoseTape(tape);
  if (json) {
    console.log(JSON.stringify({ file: files[0], network: tape.session.network, ...d }, null, 2));
  } else {
    console.log(`${tape.session.network}: ${d.verdict}${d.partial ? " (partial answer)" : ""}`);
    console.log(`Usage: ${d.usage.partnerCalls}/${LIMITS.partnerCalls} partner calls, ${d.usage.agentCalls}/${LIMITS.agentInvocations} agent invocations, ${sec(d.usage.elapsedMs)}/${LIMITS.deadlineMs / 1000} s`);
    for (const hit of d.hits) {
      console.log(`- HIT ${hit.limit} at ${sec(hit.atMs)}: "${hit.signature}"`);
      console.log(`  Fix: ${hit.fix}`);
    }
    for (const line of d.close) console.log(`- CLOSE: ${line}`);
  }
  process.exit(d.hits.length ? 1 : 0);
}

function cmdDiff(args) {
  const json = args.includes("--json");
  const markdown = args.includes("--markdown");
  const failOnLimit = args.includes("--fail-on-limit");
  const files = args.filter((a) => !a.startsWith("--"));
  if (files.length !== 2) return usage("diff requires two tape files: <before> <after>.");
  const a = loadTape(files[0]);
  const b = loadTape(files[1]);
  const d = diffTapes(a, b);
  const lines = describeDiff(d);

  if (json) {
    console.log(JSON.stringify({ before: files[0], after: files[1], summary: lines, diff: d }, null, 2));
  } else if (markdown) {
    const n = d.numbers;
    const rows = [
      ["Model calls", String(n.modelCalls.a), String(n.modelCalls.b), deltaFmt(n.modelCalls, String)],
      ["Partner calls", String(n.partnerCalls.a), String(n.partnerCalls.b), deltaFmt(n.partnerCalls, String)],
      ["Agent invocations", String(n.agentCalls.a), String(n.agentCalls.b), deltaFmt(n.agentCalls, String)],
      ["Prompt tokens", String(n.promptTokens.a), String(n.promptTokens.b), deltaFmt(n.promptTokens, String)],
      ["Completion tokens", String(n.completionTokens.a), String(n.completionTokens.b), deltaFmt(n.completionTokens, String)],
      ["Cost", formatUsd(n.costNano.a), formatUsd(n.costNano.b), deltaFmt(n.costNano, formatUsd)],
      ["Time", sec(n.elapsedMs.a), sec(n.elapsedMs.b), deltaFmt(n.elapsedMs, sec)],
    ];
    console.log("| Metric | Before | After | Change |");
    console.log("|---|---:|---:|---:|");
    for (const r of rows) console.log(`| ${r.join(" | ")} |`);
    console.log("");
    for (const line of lines) console.log(`- ${line}`);
  } else {
    console.log(`Before: ${files[0]} (${a.session.network})`);
    console.log(`After:  ${files[1]} (${b.session.network})`);
    for (const line of lines) console.log(`- ${line}`);
  }

  if (failOnLimit && d.limits.newHits.length) process.exit(1);
  process.exit(0);
}

function usage(msg = "") {
  if (msg) console.error("Error: " + msg);
  console.error("Usage:");
  console.error("  tape diff <before.tape.json> <after.tape.json> [--markdown | --json] [--fail-on-limit]");
  console.error("  tape doctor <file.tape.json> [--json]");
  console.error("  tape check <file.tape.json> [...]");
  process.exit(2);
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === "diff") cmdDiff(rest);
  else if (cmd === "doctor") cmdDoctor(rest);
  else if (cmd === "check") cmdCheck(rest);
  else usage(cmd ? `unknown command "${cmd}"` : "");
} catch (err) {
  console.error("FAIL  " + (err?.message || err));
  process.exit(1);
}
