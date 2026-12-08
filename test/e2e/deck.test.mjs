// Drive the deck the way a visitor does, in Chromium and Firefox, with no API
// key and with the partner sites removed from the server: play a sample tape
// with the Play button, switch to the changed run, compare the two tapes, and
// replay the Trace Doctor's answer.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { serve, launch } from "../../scripts/lib/harness.mjs";
import { sampleTapes } from "../unit/helpers.mjs";

process.env.PLAYWRIGHT_BROWSERS_PATH ||= `${process.env.HOME}/.cache/ms-playwright`;
delete process.env.OPENROUTER_API_KEY;

const tapes = Object.fromEntries(sampleTapes().map(({ file, tape }) => [file.replace(/\.tape\.json$/, ""), tape]));
let server;

before(async () => {
  server = await serve({ without: ["demos"], log: true });
});

after(async () => {
  await server?.close();
});

const settled = () => {
  const state = document.querySelector("#verify").dataset.state;
  return ["same", "differs", "error"].includes(state) && !document.querySelector("#play").disabled;
};

for (const browserName of ["chromium", "firefox"]) {
  test(`the deck plays, compares and diagnoses in ${browserName}`, async () => {
    const browser = await launch(browserName);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const problems = [];
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (msg) => { if (msg.type() === "error") problems.push(msg.text()); });
    try {
      await page.goto(server.base);
      await page.waitForFunction(() => document.documentElement.dataset.deck === "ready", null, { timeout: 30_000 });

      // The page is a profile 0.3 site: the runtime's assistant mount is there.
      assert.equal(await page.locator("#assistant #agent-app [data-ns-slot=chat]").count(), 1);

      // Play the first sample tape with the Play button.
      await page.selectOption("#speed", "0");
      await page.click("#play");
      await page.waitForFunction(settled, null, { timeout: 60_000 });
      const first = await page.$eval("#verify", (n) => ({ state: n.dataset.state, digest: n.dataset.digest, text: n.innerText }));
      assert.equal(first.state, "same", first.text);
      assert.equal(first.digest, tapes.garden.transcript.digest);
      assert.equal(await page.locator(".wf-row.is-hit").count(), tapes.garden.entries.filter((e) => e.kind === "llm").length);
      assert.match(await page.textContent("#answer-badges"), /Replayed from the tape, not live/);

      // The changed run: its answer is labelled partial, and the deck says so.
      await page.click("#tape-list label:nth-of-type(2)");
      await page.click("#play");
      await page.waitForFunction(settled, null, { timeout: 60_000 });
      assert.equal(await page.$eval("#verify", (n) => n.dataset.state), "same");
      assert.equal(await page.$eval("#verify", (n) => n.dataset.digest), tapes["garden-v2"].transcript.digest);
      assert.match(await page.textContent("#answer-badges"), /Partial answer/);

      // The diff names the new limit hit, and the free check names the limit.
      assert.match(await page.textContent("#diff-changes"), /New limit hit: 1 call per partner per message/);
      assert.match(await page.textContent("#doctor-verdict"), /A limit skipped a call: 1 call per partner per message/);

      // The Trace Doctor's own answer replays from its tape.
      await page.click("#doctor-play");
      await page.waitForFunction(() => document.querySelector("#doctor-out").dataset.state, null, { timeout: 60_000 });
      assert.equal(await page.$eval("#doctor-out", (n) => n.dataset.state), "same");
      assert.equal((await page.textContent("#doctor-out")).trim(), tapes.doctor.answer.trim());

      assert.deepEqual(problems, []);
    } finally {
      await browser.close();
    }
  });
}

test("the deck sent nothing to a model or a partner site", () => {
  const log = server.requests();
  assert.ok(log.some((r) => (r.path || r.url).endsWith("/deck.js")), "the server log is empty, so this check would pass for nothing");
  const reached = log.filter((r) => /^\/(demos|tape\/v1)\//.test(r.path || r.url));
  assert.deepEqual(reached.map((r) => r.path || r.url), []);
  assert.equal(log.filter((r) => r.authorization).length, 0);
});
