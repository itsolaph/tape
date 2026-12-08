// The whole visitor journey with a real model, so it only runs when
// OPENROUTER_API_KEY is set in the environment: record a tape in the deck with
// the key typed into the form, download it, then open the downloaded file on
// another server with no key and no partner sites, and replay it.
//
//   OPENROUTER_API_KEY=... node --test test/live/
//
// The key is typed into the page and nowhere else. The test checks that it is
// gone from the form afterwards and is not in the downloaded tape.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { serve, launch, freeShortPort } from "../../scripts/lib/harness.mjs";
import { findSecrets, checkTape } from "../../site/tape/core.js";

process.env.PLAYWRIGHT_BROWSERS_PATH ||= `${process.env.HOME}/.cache/ms-playwright`;
const key = process.env.OPENROUTER_API_KEY || "";

const settled = () => {
  const state = document.querySelector("#verify").dataset.state;
  return ["same", "differs", "error"].includes(state) && !document.querySelector("#play").disabled;
};

test("record in the deck, download, open elsewhere and replay with no key", { skip: !key && "set OPENROUTER_API_KEY to run" }, async () => {
  const recorder = await serve({ log: true });
  const player = await serve({ without: ["demos"], log: true, port: await freeShortPort() });
  const browser = await launch("chromium");
  try {
    // 1. Record with the key, as a visitor would.
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    const problems = [];
    page.on("pageerror", (error) => problems.push(error.message));
    await page.goto(recorder.base);
    await page.waitForFunction(() => document.documentElement.dataset.deck === "ready", null, { timeout: 30_000 });
    await page.selectOption("#rec-site", "demos/garden/");
    await page.fill("#rec-key", key);
    await page.click("#rec-go");
    await page.waitForFunction(() => {
      const status = document.querySelector("#rec-status");
      return /^Recorded and checked/.test(status.textContent) || status.classList.contains("is-error");
    }, null, { timeout: 180_000 });
    const status = await page.textContent("#rec-status");
    assert.match(status, /^Recorded and checked/, status);
    assert.equal(await page.inputValue("#rec-key"), "", "the key is still in the form");
    assert.equal(await page.isVisible("#rec-download"), true);

    const [download] = await Promise.all([page.waitForEvent("download"), page.click("#rec-download")]);
    assert.match(download.suggestedFilename(), /^garden_planner-.+\.tape\.json$/);
    const text = readFileSync(await download.path(), "utf8");
    assert.ok(!text.includes(key), "the key reached the downloaded tape");
    assert.deepEqual(findSecrets(text), []);
    const tape = JSON.parse(text);
    assert.equal(checkTape(tape).ok, true);
    assert.ok(tape.summary.modelCalls > 0);
    assert.deepEqual(problems, []);
    await context.close();
    assert.equal(recorder.requests().filter((r) => r.authorization).length, 0, "the key was sent to the site's own server");

    // 2. Open the downloaded file somewhere else and replay it, with no key.
    const elsewhere = await browser.newContext();
    const visitor = await elsewhere.newPage();
    await visitor.goto(player.base);
    await visitor.waitForFunction(() => document.documentElement.dataset.deck === "ready", null, { timeout: 30_000 });
    await visitor.setInputFiles("#open-file", { name: "mine.tape.json", mimeType: "application/json", buffer: Buffer.from(text) });
    await visitor.selectOption("#speed", "0");
    await visitor.click("#play");
    await visitor.waitForFunction(settled, null, { timeout: 60_000 });
    const verify = await visitor.$eval("#verify", (n) => ({ state: n.dataset.state, digest: n.dataset.digest, text: n.innerText }));
    assert.equal(verify.state, "same", verify.text);
    assert.equal(verify.digest, tape.transcript.digest);
    await elsewhere.close();
    const reached = player.requests().map((r) => r.path || r.url).filter((p) => /^\/(demos|tape\/v1)\//.test(p));
    assert.deepEqual(reached, []);
  } finally {
    await browser.close();
    await recorder.close();
    await player.close();
  }
});
