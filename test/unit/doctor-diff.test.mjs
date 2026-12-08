import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RULES, diagnoseText, diagnoseTape, doctorQuestion } from "../../site/tape/doctor.js";
import { diffLines, diffWords, wordOverlap, diffTapes, describeDiff } from "../../site/tape/diff.js";
import { ROOT, tape } from "./helpers.mjs";

// The sentences the vendored runtime itself writes when it stops a call.
const runner = readFileSync(join(ROOT, "site/runtime/runner.js"), "utf8") + readFileSync(join(ROOT, "site/runtime/remote.js"), "utf8");

test("every rule matches the sentence it says the runtime writes", () => {
  for (const rule of RULES) {
    const [first] = rule.says.split(" (or: ");
    const found = diagnoseText(`Skipped X: ${first}. Continue with available results.`);
    assert.equal(found[0]?.rule, rule.id, rule.says);
  }
});

test("the runtime still writes the sentences the rules match", () => {
  for (const needle of ["third-party calls was reached", "already consulted for this query", "agent invocations was reached",
    "90-second query deadline was reached", "composition deadline was reached", "composition depth limit", "composition cycle detected",
    "already in this request's call chain"]) {
    assert.ok(runner.includes(needle), `runtime no longer says: ${needle}`);
  }
});

test("a plain line matches no rule", () => {
  assert.deepEqual(diagnoseText("The model answered in 3 seconds."), []);
});

test("the first sample run hit no limit; the changed one hit one call per partner", () => {
  const before = diagnoseTape(tape("garden"));
  const after = diagnoseTape(tape("garden-v2"));
  assert.equal(before.hits.length, 0);
  assert.ok(after.hits.length >= 1);
  assert.equal(after.hits[0].rule, "one-call-per-partner");
  assert.match(after.verdict, /1 call per partner/);
  assert.match(doctorQuestion(tape("garden-v2")), /already consulted for this query/);
  assert.equal(doctorQuestion(tape("garden")), "");
});

test("line diff keeps order and marks both sides", () => {
  const ops = diffLines(["a", "b", "c"], ["a", "x", "c", "d"]);
  assert.deepEqual(ops.map((o) => o.op + o.text), ["samea", "delb", "addx", "samec", "addd"]);
  assert.deepEqual(diffWords("cover at night", "cover at night").map((o) => o.op), ["same", "same", "same"]);
  const words = diffWords("sow beans on Saturday", "sow garlic on Saturday");
  assert.deepEqual(words.map((o) => o.op + ":" + o.text), ["same:sow", "del:beans", "add:garlic", "same:on", "same:Saturday"]);
  assert.equal(wordOverlap(words), 0.75);
  assert.equal(wordOverlap(diffWords("a b", "c d")), 0);
});

test("the diff of the two sample tapes shows the network change", () => {
  const d = diffTapes(tape("garden"), tape("garden-v2"));
  assert.equal(d.sameQuestion, true);
  assert.equal(d.sameRun, false);
  assert.ok(d.limits.newHits.some((h) => h.rule === "one-call-per-partner"));
  assert.ok(d.transcript.added > 0);
  const text = describeDiff(d).join(" ");
  assert.match(text, /New limit hit: 1 call per partner/);
  const same = diffTapes(tape("garden"), tape("garden"));
  assert.equal(same.sameRun, true);
  assert.deepEqual(describeDiff(same), ["Same run: both tapes have the same transcript digest."]);
});
