// End-to-end check for the three community workflows:
// 1) Recording any external CORS-open agentic website by URL, then shutting down
//    both the external site and the model router and replaying 100% offline.
// 2) Loading visitor .tape.json files directly into the Diff section.
// 3) Using the mobile navigation menu at phone width.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serve, launch, freePort, SITE } from "../../scripts/lib/harness.mjs";

process.env.PLAYWRIGHT_BROWSERS_PATH ||= `${process.env.HOME}/.cache/ms-playwright`;
delete process.env.OPENROUTER_API_KEY;

function startJsonServer(handler) {
  return new Promise(async (resolve, reject) => {
    const port = await freePort();
    const srv = http.createServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, HTTP-Referer, X-Title");
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        return res.end();
      }
      handler(req, res);
    });
    srv.once("error", reject);
    srv.listen(port, "localhost", () => resolve({
      port,
      base: `http://localhost:${port}/`,
      close: () => new Promise((done) => srv.close(done)),
    }));
  });
}

let deckServer;

before(async () => {
  deckServer = await serve({ without: ["demos"], log: true });
});

after(async () => {
  await deckServer?.close();
});

for (const browserName of ["chromium", "firefox"]) {
  test(`record an external agentic site by URL and replay offline in ${browserName}`, async () => {
    let routerCalls = 0;
    const mockRouter = await startJsonServer((req, res) => {
      if (req.method === "POST" && /\/chat\/completions\/?$/.test(req.url)) {
        routerCalls++;
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          let model = "openai/gpt-4o-mini";
          try { model = JSON.parse(raw).model || model; } catch {}
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            id: "chatcmpl-ext-1",
            object: "chat.completion",
            model,
            choices: [{
              index: 0,
              message: {
                role: "assistant",
                content: "Limit hit: 4 third-party calls per message. Why: the network asked too many partners. Fix: merge calls or trim partners.",
              },
              finish_reason: "stop",
            }],
            usage: { prompt_tokens: 120, completion_tokens: 28, cost: 0.000035 },
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    const baseManifest = JSON.parse(readFileSync(join(SITE, "agent-manifest.json"), "utf8"));
    baseManifest.brand = "External Clinic";
    baseManifest.llm_router = {
      base_url: mockRouter.base + "v1",
      byok_router: mockRouter.base + "v1",
      mock: false,
    };
    const networkJson = readFileSync(join(SITE, "trace_doctor.network.json"), "utf8");
    const linksJson = readFileSync(join(SITE, "links.json"), "utf8");

    const externalSite = await startJsonServer((req, res) => {
      const path = req.url.split("?")[0];
      if (path === "/clinic/agent-manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(baseManifest));
      }
      if (path === "/clinic/trace_doctor.network.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(networkJson);
      }
      if (path === "/clinic/links.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(linksJson);
      }
      res.writeHead(404);
      res.end("not found");
    });

    const browser = await launch(browserName);
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const problems = [];
    page.on("pageerror", (err) => problems.push(err.message));

    try {
      await page.goto(deckServer.base);
      await page.waitForFunction(() => document.documentElement.dataset.deck === "ready", null, { timeout: 30_000 });

      // 1. Choose custom URL mode, enter external site URL, probe its manifest.
      await page.selectOption("#rec-site", "__custom__");
      await page.fill("#rec-url", externalSite.base + "clinic");
      await page.click("#rec-probe");
      await page.waitForFunction(
        () => /External Clinic/.test(document.querySelector("#rec-key-hint")?.textContent || ""),
        null,
        { timeout: 15_000 },
      );
      assert.match(await page.textContent("#rec-key-hint"), new RegExp(`localhost:${mockRouter.port}`));

      // 2. Record a live session against the external site & mock router.
      const dummyKey = "visitor-demo-key-9999";
      await page.fill("#rec-query", "Why was my 5th partner call skipped?");
      await page.fill("#rec-key", dummyKey);
      await page.click("#rec-go");
      await page.waitForFunction(
        () => /Recorded and checked:/.test(document.querySelector("#rec-status")?.textContent || ""),
        null,
        { timeout: 45_000 },
      );
      assert.ok(routerCalls >= 1, "mock router should have been called during recording");
      assert.equal(await page.locator("#rec-download").isVisible(), true);
      const callsAfterRecord = routerCalls;

      // 3. Shut down BOTH external servers, then replay the newly recorded tape offline.
      await externalSite.close();
      await mockRouter.close();

      await page.selectOption("#speed", "0");
      await page.click("#play");
      await page.waitForFunction(
        () => ["same", "differs", "error"].includes(document.querySelector("#verify")?.dataset.state) && !document.querySelector("#play").disabled,
        null,
        { timeout: 30_000 },
      );
      const verify = await page.$eval("#verify", (n) => ({ state: n.dataset.state, text: n.innerText }));
      assert.equal(verify.state, "same", verify.text);
      assert.match(verify.text, /0 live model calls/);
      assert.equal(routerCalls, callsAfterRecord, "offline replay must not hit the router");
      assert.equal((await page.textContent("body")).includes(dummyKey), false);

      // 4. Load a tape file directly into the Diff section.
      await page.setInputFiles("#diff-open-a", join(SITE, "tapes/doctor.tape.json"));
      await page.waitForFunction(() => /different questions/i.test(document.querySelector("#diff-changes")?.textContent || ""), null, { timeout: 10_000 });
      assert.match(await page.textContent("#diff-changes"), /different questions/);

      // 5. Mobile nav menu is visible and usable at phone width.
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.locator("#mobile-nav summary").isVisible(), true);
      await page.click("#mobile-nav summary");
      assert.equal(await page.locator("#mobile-nav .mobile-nav-panel a[href='#doctor']").isVisible(), true);

      assert.deepEqual(problems, []);
    } finally {
      await browser.close();
      await externalSite.close().catch(() => {});
      await mockRouter.close().catch(() => {});
    }
  });
}
