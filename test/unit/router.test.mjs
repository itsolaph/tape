import { test } from "node:test";
import assert from "node:assert/strict";
import { TapeIndex, isSessionRequest } from "../../site/tape/router.js";

const llm = (id, key, looseKey = key + "~") => ({ id, kind: "llm", key, looseKey });
const get = (id, key) => ({ id, kind: "get", key, looseKey: key });

test("parallel calls are answered by what they ask, in any arrival order", () => {
  const entries = [llm(0, "A"), llm(1, "B"), llm(2, "C")];
  for (const order of [["A", "B", "C"], ["C", "A", "B"], ["B", "C", "A"]]) {
    const index = new TapeIndex(entries);
    const served = order.map((key) => index.take({ key, looseKey: "none" }, "llm").entry.id);
    assert.deepEqual(served, order.map((key) => ({ A: 0, B: 1, C: 2 })[key]));
    assert.deepEqual(index.unusedModelCalls(), []);
  }
});

test("a recorded model call is served once; the same request twice takes the next recording", () => {
  const index = new TapeIndex([llm(0, "A"), llm(5, "A")]);
  assert.equal(index.take({ key: "A", looseKey: "x" }, "llm").entry.id, 0);
  assert.equal(index.take({ key: "A", looseKey: "x" }, "llm").entry.id, 5);
  assert.equal(index.take({ key: "A", looseKey: "x" }, "llm"), null);
});

test("a file may be read again", () => {
  const index = new TapeIndex([get(1, "GET {site}/a.json")]);
  assert.equal(index.take({ key: "GET {site}/a.json", looseKey: "GET {site}/a.json" }, "get").match, "exact");
  const again = index.take({ key: "GET {site}/a.json", looseKey: "GET {site}/a.json" }, "get");
  assert.equal(again.match, "repeat");
  assert.equal(again.entry.id, 1);
});

test("the loose key is a fallback, and a miss is a miss", () => {
  const index = new TapeIndex([llm(0, "A", "LOOSE")]);
  assert.equal(index.take({ key: "B", looseKey: "LOOSE" }, "llm").match, "loose");
  assert.equal(index.take({ key: "Z", looseKey: "ZZ" }, "llm"), null);
  const fresh = new TapeIndex([llm(0, "A", "LOOSE")]);
  assert.deepEqual(fresh.unusedModelCalls(), [0]);
});

test("only session traffic is recorded", () => {
  const scope = "http://localhost:4173/";
  const yes = [
    ["POST", "https://openrouter.ai/api/v1/chat/completions"],
    ["POST", scope + "tape/v1/chat/completions"],
    ["GET", "https://partner.example/agent-manifest.json"],
    ["GET", scope + "demos/garden/garden_planner.network.json"],
    ["GET", scope + "demos/garden/index.html"],
    ["GET", scope + "agent-manifest.json"],
    ["GET", scope + "trace_doctor.network.json"],
  ];
  const no = [
    ["GET", scope + "index.html"],
    ["GET", scope + "runtime/engine.js"],
    ["GET", scope + "tapes/garden.tape.json"],
    ["POST", scope + "upload"],
    ["GET", "data:text/plain,hi"],
  ];
  for (const [method, url] of yes) assert.equal(isSessionRequest({ method, url, scope }), true, `${method} ${url}`);
  for (const [method, url] of no) assert.equal(isSessionRequest({ method, url, scope }), false, `${method} ${url}`);
});
