import { test } from "node:test";
import assert from "node:assert/strict";
import {
  stable, siteInfo, normalizeSiteUrl, normalizeHost, rebase, requestKeys, checkTape, findSecrets,
  usageOf, formatUsd, transcriptDigest, transcriptLines, summarize,
} from "../../site/tape/core.js";
import { trace } from "./helpers.mjs";

test("stable JSON sorts keys and keeps array order", () => {
  assert.equal(stable({ b: 1, a: [3, 1, { d: 1, c: 2 }] }), '{"a":[3,1,{"c":2,"d":1}],"b":1}');
  assert.equal(stable({ a: undefined, b: null }), '{"b":null}');
});

test("an address on one host comes back on another", () => {
  const a = siteInfo("http://localhost:4173/");
  const b = siteInfo("https://example.org/");
  const text = "see http://localhost:4173/demos/garden/ and localhost:4173";
  const stored = normalizeHost(text, a);
  assert.equal(stored, "see {site}/demos/garden/ and {host}");
  assert.equal(rebase(stored, b), "see https://example.org/demos/garden/ and example.org");
});

test("a model call has the same key on any host and with any key in the headers", async () => {
  const body = (host) => JSON.stringify({ model: "m", messages: [{ role: "user", content: `from http://${host}/demos/x/` }], stream: true });
  const one = await requestKeys({ method: "POST", url: "https://router.example/v1/chat/completions", bodyText: body("localhost:4173"), site: siteInfo("http://localhost:4173/") });
  const two = await requestKeys({ method: "POST", url: "http://localhost:9999/tape/v1/chat/completions", bodyText: body("localhost:9999"), site: siteInfo("http://localhost:9999/") });
  assert.equal(one.key, two.key);
  assert.match(one.key, /^LLM [0-9a-f]{64}$/);
  assert.equal(one.body.messages[0].content, "from {site}/demos/x/");
});

test("key order inside a request body does not change its key, content does", async () => {
  const url = "https://r.example/v1/chat/completions";
  const a = await requestKeys({ method: "POST", url, bodyText: '{"model":"m","stream":true}' });
  const b = await requestKeys({ method: "POST", url, bodyText: '{"stream":true,"model":"m"}' });
  const c = await requestKeys({ method: "POST", url, bodyText: '{"stream":true,"model":"n"}' });
  assert.equal(a.key, b.key);
  assert.notEqual(a.key, c.key);
});

test("the loose key sets the runtime's counters aside, the exact key does not", async () => {
  const url = "https://r.example/v1/chat/completions";
  const a = await requestKeys({ method: "POST", url, bodyText: '{"messages":["invocation cruse-3"]}' });
  const b = await requestKeys({ method: "POST", url, bodyText: '{"messages":["invocation cruse-11"]}' });
  assert.notEqual(a.key, b.key);
  assert.equal(a.looseKey, b.looseKey);
});

test("a file is keyed by method and address", async () => {
  const k = await requestKeys({ method: "get", url: "http://localhost:4173/demos/a/agent-manifest.json#x", site: siteInfo("http://localhost:4173/") });
  assert.equal(k.key, "GET {site}/demos/a/agent-manifest.json");
  assert.equal(k.body, null);
});

test("checkTape names what is wrong", () => {
  assert.equal(checkTape(null).ok, false);
  const bad = checkTape({ format: "tape/0", session: { site: "", network: "n", query: "q" }, entries: [{ id: 1, kind: "put", url: "ftp://x", response: {} }] });
  assert.equal(bad.ok, false);
  const text = bad.errors.join("\n");
  for (const part of ["format", "session.site", "entries[0].kind", "entries[0].url", "entries[0].key", "entries[0].response"]) {
    assert.ok(text.includes(part), `expected an error about ${part}`);
  }
});

test("credentials are found wherever they are", () => {
  assert.deepEqual(findSecrets('{"answer":"plain text"}'), []);
  assert.ok(findSecrets("sk-or-v1-" + "0123456789abcdef0123").length >= 1);
  // Fixtures are built from parts so this file itself never looks like it holds a key.
  assert.ok(findSecrets(["Authorization:", "Bearer", "abcdefghij0123456789"].join(" ")).length >= 1);
  assert.ok(findSecrets(JSON.stringify({ ["author" + "ization"]: "x" })).length >= 1);
});

test("usage and cost come from the recorded stream", () => {
  const body = [
    'data: {"choices":[{"delta":{"content":"hi"}}],"model":"openai/gpt-4o-mini"}',
    'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100,"cost":0.00021}}',
    "data: [DONE]",
  ].join("\n\n");
  const u = usageOf({ kind: "llm", request: { model: "openai/gpt-4o-mini" }, response: { contentType: "text/event-stream", body } });
  assert.deepEqual(u, { model: "openai/gpt-4o-mini", promptTokens: 1000, completionTokens: 100, costNano: 210000 });
  const priced = usageOf({ kind: "llm", request: { model: "openai/gpt-4o-mini" }, response: { contentType: "application/json", body: '{"usage":{"prompt_tokens":1000000,"completion_tokens":0}}' } });
  assert.equal(priced.costNano, 150_000_000);
  assert.equal(formatUsd(210000), "$0.000210");
  assert.equal(formatUsd(null), "n/a");
});

test("the transcript digest ignores time, ids and routes, not content", async () => {
  const run = (t0, idBase, endpoint, text) => trace([
    { kind: "agent", phase: "start", id: `s${idBase}`, t: t0, wall: t0, agent: "a" },
    { kind: "model_call", phase: "start", id: `s${idBase + 1}`, parent: `s${idBase}`, t: t0 + 1, wall: t0 + 1, model: "m", endpoint },
    { kind: "model_call", phase: "end", id: `s${idBase + 1}`, t: t0 + 9, durationMs: 8, wall: t0 + 9 },
    { kind: "agent_result", phase: "note", parent: `s${idBase}`, t: t0 + 10, wall: t0 + 10, text },
    { kind: "agent", phase: "end", id: `s${idBase}`, t: t0 + 11, wall: t0 + 11 },
  ]);
  const a = await transcriptDigest(run(5, 1, "https://r.example/v1/chat/completions", "dry"));
  const b = await transcriptDigest(run(99999, 40, "http://localhost:1/tape/v1/chat/completions", "dry"));
  const c = await transcriptDigest(run(5, 1, "https://r.example/v1/chat/completions", "wet"));
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.deepEqual(transcriptLines(run(5, 1, "e", "dry")), ["agent a", "  model_call m", "  ·agent_result"]);
});

test("the transcript digest does not depend on how long the site's host name is", async () => {
  // The runtime cuts previews to a fixed length while they still hold the real
  // address, so the same run leaves a different preview on a longer host.
  const run = (base) => {
    const content = JSON.stringify({ text: "Bed 3 is free.", source: { origin: new URL(base).origin, agent: "plot_keeper" } });
    return [trace([
      { kind: "tool_call", phase: "start", id: "s1", t: 1, tool: "ask_peer", url: `${base}demos/garden/` },
      { kind: "tool_call", phase: "end", id: "s1", t: 2, resultPreview: content.slice(0, 60), result: content },
      { kind: "agent_result", phase: "note", t: 3, preview: content.slice(0, 50), text: content },
    ]), siteInfo(base)];
  };
  const [shortTrace, shortSite] = run("http://localhost:4173/");
  const [longTrace, longSite] = run("https://a-much-longer-host.example.org/tape/");
  assert.equal(await transcriptDigest(shortTrace, { site: shortSite }), await transcriptDigest(longTrace, { site: longSite }));
});

test("summarize counts partners other than the recorded site", () => {
  const entries = [
    { id: 0, kind: "get", url: "{site}/demos/garden/agent-manifest.json", endMs: 5 },
    { id: 1, kind: "get", url: "{site}/demos/almanac/agent-manifest.json", endMs: 9 },
    { id: 2, kind: "llm", url: "x", request: { model: "openai/gpt-4o-mini" }, response: { contentType: "application/json", body: '{"usage":{"prompt_tokens":10,"completion_tokens":5}}' }, endMs: 30 },
  ];
  const s = summarize({ session: { site: "{site}/demos/garden/" }, entries, stats: { runMs: 31 } });
  assert.deepEqual(s.partners, ["{site}/demos/almanac/"]);
  assert.equal(s.modelCalls, 1);
  assert.equal(s.files, 2);
  assert.equal(s.promptTokens, 10);
  assert.equal(s.elapsedMs, 31);
});

test("normalizeSiteUrl cleans directory, index, and manifest URLs and rejects unsafe schemes", () => {
  assert.equal(normalizeSiteUrl("https://example.org/app").base, "https://example.org/app/");
  assert.equal(normalizeSiteUrl("https://example.org/app/").manifestUrl, "https://example.org/app/agent-manifest.json");
  assert.equal(normalizeSiteUrl("https://example.org/app/agent-manifest.json?v=1#top").base, "https://example.org/app/");
  assert.equal(normalizeSiteUrl("https://example.org/app/index.html").base, "https://example.org/app/");
  assert.throws(() => normalizeSiteUrl(""), /Enter the URL/);
  assert.throws(() => normalizeSiteUrl("not a url"), /full http/);
  assert.throws(() => normalizeSiteUrl("javascript:alert(1)"), /Only http/);
  assert.throws(() => normalizeSiteUrl("ftp://example.org/site"), /Only http/);
});

test("subpath hosting normalises root-relative demo URLs to {site}/demos/", async () => {
  const sub = siteInfo("https://example.org/tape/");
  assert.equal(normalizeHost("https://example.org/demos/almanac/agent-manifest.json", sub), "{site}/demos/almanac/agent-manifest.json");
  const k = await requestKeys({ method: "GET", url: "https://example.org/demos/almanac/agent-manifest.json", site: sub });
  assert.equal(k.key, "GET {site}/demos/almanac/agent-manifest.json");
});
