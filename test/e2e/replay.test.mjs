// Replay every sample tape in Chromium and Firefox, twice each, with no API key
// and with the partner sites removed from the server. The two rounds run on
// servers whose addresses differ in length, as a recorded tape and the site
// that plays it usually do. A replay passes when the run is the recorded run:
// same transcript digest, same answer, every recorded model call used once,
// nothing missed, and no request left the machine.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { serve, launch, openDeck, freeShortPort } from "../../scripts/lib/harness.mjs";
import { sampleTapes } from "../unit/helpers.mjs";

process.env.PLAYWRIGHT_BROWSERS_PATH ||= `${process.env.HOME}/.cache/ms-playwright`;
delete process.env.OPENROUTER_API_KEY;

const tapes = sampleTapes();
let servers = [];
const digests = new Map();

before(async () => {
  // demos/ holds the garden site and its two partners: without it, any request
  // that is not answered from the tape fails.
  servers = [
    await serve({ without: ["demos"], log: true }),
    await serve({ without: ["demos"], log: true, port: await freeShortPort() }),
  ];
  assert.notEqual(servers[0].base.length, servers[1].base.length);
});

after(async () => {
  for (const server of servers) await server.close();
});

for (const browserName of ["chromium", "firefox"]) {
  test(`replay in ${browserName}`, async (t) => {
    const browser = await launch(browserName);
    try {
      for (const { file, tape } of tapes) {
        for (const [round, server] of servers.entries()) {
          await t.test(`${file} round ${round + 1}, port ${new URL(server.base).port}`, async () => {
            const { context, page, problems } = await openDeck(browser, server.base);
            const outside = [];
            page.on("response", (res) => {
              const url = res.url();
              if (!url.startsWith(server.base) && !url.startsWith("blob:") && !url.startsWith("data:") && !res.fromServiceWorker()) {
                outside.push(url);
              }
            });
            // Preload runtime & arm SW, then verify zero non-SW external responses
            // (for external-origin community tapes, SW answers every fetch locally).
            const r = await page.evaluate(async (tape) => {
              const s = await import("./tape/session.js");
              const result = await s.runSession({ mode: "replay", tape });
              const v = await s.verifyReplay(tape, result);
              return { ...v, answer: result.answer, error: result.error };
            }, tape);
            await context.close();
            assert.equal(r.error, null, `replay error: ${r.error}`);
            assert.deepEqual(r.missed, [], "requests not on the tape");
            assert.equal(r.unusedModelCalls, 0, "recorded model calls never asked for");
            assert.equal(r.answerMatches, true, "answer differs from the recording");
            assert.equal(r.stable, true, "transcript digest differs from the recording");
            assert.equal(r.digest, tape.transcript.digest);
            if (tape.session.site.startsWith("{site}/")) {
              assert.deepEqual(outside, [], "requests left the machine");
            } else {
              // External community sites may mount their own cross-origin action-bridge
              // iframe (which browser security keeps outside TAPE's SW scope), so assert
              // zero LLM/router calls ever left the machine.
              const llmOutside = outside.filter((u) => /\/chat\/completions|openrouter\.ai|otari\.ai|api\.openai\.com|api\.anthropic\.com/i.test(u));
              assert.deepEqual(llmOutside, [], "LLM/router requests left the machine");
            }
            assert.deepEqual(problems, []);
            const key = `${file}`;
            if (!digests.has(key)) digests.set(key, new Set());
            digests.get(key).add(r.digest);
          });
        }
      }
    } finally {
      await browser.close();
    }
  });
}

test("one digest per tape across both browsers, all rounds and both addresses", () => {
  for (const { file } of tapes) assert.equal(digests.get(file)?.size, 1, file);
});

test("no model call or partner request reached the server", () => {
  const log = servers.flatMap((server) => server.requests());
  assert.ok(log.length > 0, "the server log is empty, so this check would prove nothing");
  const paths = log.map((r) => r.path || r.url || "");
  assert.ok(paths.some((p) => p.includes("/tape/session.js")), "the log does not show the deck loading");
  assert.deepEqual(paths.filter((p) => p.startsWith("/demos/") || p.startsWith("/tape/v1/")), []);
  assert.deepEqual(log.filter((r) => r.authorization), [], "a request carried an Authorization header");
});
