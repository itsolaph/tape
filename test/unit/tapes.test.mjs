import { test } from "node:test";
import assert from "node:assert/strict";
import { checkTape, findSecrets, summarize } from "../../site/tape/core.js";
import { TapeIndex } from "../../site/tape/router.js";
import { rowsOf, joinEntries } from "../../site/tape/timeline.js";
import { sampleTapes } from "./helpers.mjs";

const tapes = sampleTapes();

test("there are sample tapes", () => {
  assert.ok(tapes.length >= 3, "expected the garden, changed garden and doctor tapes");
});

for (const { file, tape } of tapes) {
  test(`${file} is a valid tape`, () => {
    const check = checkTape(tape);
    assert.deepEqual(check.errors, []);
    assert.ok(tape.answer && !tape.error, "a sample tape ends with an answer");
  });

  test(`${file} carries no credential, host or local path`, () => {
    const text = JSON.stringify(tape);
    assert.deepEqual(findSecrets(text), []);
    for (const leak of [/localhost/, /127\.0\.0\.1/, /\/home\//, /\/Users\//, /[A-Z]:\\\\/]) {
      assert.doesNotMatch(text, leak);
    }
  });

  test(`${file}: every model call has its own recorded request`, () => {
    const llm = tape.entries.filter((e) => e.kind === "llm");
    assert.equal(new Set(llm.map((e) => e.key)).size, llm.length, "two model calls share a key");
    const index = new TapeIndex(tape.entries);
    for (const e of llm) assert.equal(index.take(e, "llm").entry.id, e.id);
    assert.deepEqual(index.unusedModelCalls(), []);
  });

  test(`${file}: summary and waterfall agree with the entries`, () => {
    const s = summarize(tape);
    assert.deepEqual(s, tape.summary);
    const rows = joinEntries(rowsOf(tape.timeline), tape.entries);
    const calls = rows.filter((r) => r.kind === "model_call");
    assert.equal(calls.length, s.modelCalls);
    assert.ok(calls.every((r) => Number.isInteger(r.entryId)), "a model call row has no recorded exchange");
    assert.ok(rows.every((r) => r.endMs >= r.startMs));
  });
}
