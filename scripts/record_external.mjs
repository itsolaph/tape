// record_external.mjs — record a live public Open Agentic Web directory site,
// or run a frozen-partner model swap against an existing tape, verify offline
// replay with zero network calls and zero API keys, then save under site/tapes/.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serve, launch, openDeck, freeShortPort, SITE } from "./lib/harness.mjs";

const args = process.argv.slice(2);
const flag = (name, def = "") => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};

const swapFile = flag("--swap");
const siteUrl = flag("--url");
const query = flag("--query");
const name = flag("--name");
const title = flag("--title");
const note = flag("--note");
const author = flag("--author");
const routerOverride = flag("--router", "https://openrouter.ai/api/v1");
const modelOverride = flag("--model", "openai/gpt-4o-mini");

if (!name || (!swapFile && (!siteUrl || !query))) {
  console.error("Usage: node scripts/record_external.mjs --name <slug> (--url <site> --query <q> | --swap <file>) [--router <url>] [--model <m>]");
  process.exit(2);
}

const key = process.env.OPENROUTER_API_KEY || process.env.OTARI_API_KEY || "";
if (!key) {
  console.error("Set OPENROUTER_API_KEY (or OTARI_API_KEY) in the environment.");
  process.exit(2);
}

const baseTape = swapFile ? JSON.parse(readFileSync(join(SITE, "tapes", swapFile), "utf8")) : null;
const out = join(SITE, "tapes", name + ".tape.json");

const server = await serve();
const browser = await launch("chromium");
let player = null;
let failed = false;

try {
  const { context, page, problems } = await openDeck(browser, server.base);
  const tape = await page.evaluate(async ({ baseTape, siteUrl, query, key, routerOverride, modelOverride, title, note, author }) => {
    const s = await import("./tape/session.js");
    const mode = baseTape ? "swap" : "record";
    const result = await s.runSession({
      mode,
      site: baseTape ? "" : siteUrl,
      query: baseTape ? "" : query,
      tape: baseTape,
      key,
      routerOverride,
      modelOverride,
    });
    if (result.error) throw new Error("Session error: " + result.error);
    const meta = {
      title: title || (baseTape ? `${baseTape.title} (${modelOverride})` : query.slice(0, 80)),
      note,
      model: modelOverride,
      router: routerOverride,
      sourceUrl: baseTape?.session?.sourceUrl || siteUrl,
      sourceAuthor: author || baseTape?.session?.sourceAuthor || "",
      swappedFrom: baseTape ? (baseTape.transcript?.digest || "") : "",
    };
    const tape = await s.makeTape(result, meta);
    s.assertClean(tape, [key]);
    return tape;
  }, { baseTape, siteUrl, query, key, routerOverride, modelOverride, title, note, author });
  await context.close();

  const text = JSON.stringify(tape, null, 2) + "\n";
  if (text.includes(key)) throw new Error("Key leaked into tape. Aborting.");
  console.log(`recorded: ${tape.entries.length} exchanges, ${tape.summary.modelCalls} model calls, partners: ${tape.summary.partners.join(", ") || "none"}`);
  console.log(`answer: ${String(tape.answer || "").slice(0, 200)}`);
  if (problems.length) console.log("page errors:", problems);

  // Verify 100% offline replay on a second server with different port length and no demos
  player = await serve({ without: ["demos"], port: await freeShortPort() });
  const replay = await openDeck(browser, player.base);
  const check = await replay.page.evaluate(async (tape) => {
    const s = await import("./tape/session.js");
    const result = await s.runSession({ mode: "replay", tape });
    const v = await s.verifyReplay(tape, result);
    return { ...v, lines: undefined, answer: (result.answer || "").slice(0, 120), error: result.error };
  }, tape);
  await replay.context.close();
  console.log("replay check:", JSON.stringify(check));
  if (!check.stable || !check.answerMatches || check.misses || check.unusedModelCalls) {
    failed = true;
    console.error("Replay check FAILED. Not saving tape.");
  } else {
    writeFileSync(out, text);
    console.log("saved:", out.slice(SITE.length + 1), `(${text.length} bytes)`);
  }
} finally {
  await browser.close();
  await server.close();
  await player?.close();
}
process.exit(failed ? 1 : 0);
