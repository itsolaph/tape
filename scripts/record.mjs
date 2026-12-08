// record.mjs — record a demo session into a tape, with a real model.
//
//   OPENROUTER_API_KEY=… node scripts/record.mjs <demo> [--name file] [--title "…"]
//
// <demo> is a folder under site/demos/ (garden, garden-v2) or "doctor" for the
// site's own Trace Doctor network. The key is read from the environment, handed
// to the page's memory for this one session, and checked to be absent from the
// tape before anything is written. The tape is then replayed once with no key,
// and only saved if the replay reproduces the recording.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { serve, launch, openDeck, freeShortPort, SITE } from "./lib/harness.mjs";

const DEMOS = {
  garden: {
    site: "demos/garden/",
    query: "Bed 3 is free this weekend. What can we sow there on Saturday, and will it need a cover at night?",
    title: "Garden planner: sowing weekend",
    note: "Three tools in parallel: one local agent and two partner sites.",
  },
  "garden-v2": {
    site: "demos/garden-v2/",
    query: "Bed 3 is free this weekend. What can we sow there on Saturday, and will it need a cover at night?",
    title: "Garden planner after a change: one almanac call per night",
    note: "The same question after the network changed. The second almanac call hits the one-call-per-partner limit.",
  },
  doctor: {
    site: "",
    query: "My run says: Skipped Almanac (partner site): that network was already consulted for this query. Why, and how do I fix it?",
    title: "Trace Doctor: one call per partner",
    note: "The Trace Doctor network explains the limit the changed garden planner hit.",
  },
};

const args = process.argv.slice(2);
const demoName = args[0];
const demo = DEMOS[demoName];
if (!demo) {
  console.error(`Usage: node scripts/record.mjs <${Object.keys(DEMOS).join("|")}> [--name file]`);
  process.exit(2);
}
const flag = (name) => {
  const i = args.indexOf(name);
  return i > 0 ? args[i + 1] : null;
};
const key = process.env.OPENROUTER_API_KEY || "";
if (!key) {
  console.error("Set OPENROUTER_API_KEY in the environment. It is never written to disk.");
  process.exit(2);
}
const model = "openai/gpt-4o-mini";
const out = join(SITE, "tapes", (flag("--name") || demoName) + ".tape.json");

const server = await serve();
const browser = await launch("chromium");
let player = null;
let failed = false;
try {
  const { context, page, problems } = await openDeck(browser, server.base);
  const tape = await page.evaluate(async ({ demo, key, model }) => {
    const s = await import("./tape/session.js");
    const result = await s.runSession({ mode: "record", site: s.DECK.base + demo.site, query: demo.query, key });
    const tape = await s.makeTape(result, { title: demo.title, note: demo.note, model });
    s.assertClean(tape, [key]);
    return tape;
  }, { demo, key, model });
  await context.close();
  const text = JSON.stringify(tape, null, 2) + "\n";
  if (text.includes(key)) throw new Error("The key reached the tape. Nothing was written.");
  console.log(`recorded: ${tape.entries.length} exchanges, ${tape.summary.modelCalls} model calls, partners ${tape.summary.partners.join(", ") || "none"}`);
  console.log(`answer: ${tape.answer ?? "(none) " + tape.error}`);
  if (problems.length) console.log("page errors:", problems);

  // Replay once, with no key, before keeping the tape: on a second server with
  // a shorter address and no partner sites, the way a visitor will play it.
  player = await serve({ without: ["demos"], port: await freeShortPort() });
  const replay = await openDeck(browser, player.base);
  const check = await replay.page.evaluate(async (tape) => {
    const s = await import("./tape/session.js");
    const result = await s.runSession({ mode: "replay", tape });
    const v = await s.verifyReplay(tape, result);
    return { ...v, lines: undefined, answer: result.answer, error: result.error };
  }, tape);
  await replay.context.close();
  console.log("replay check:", JSON.stringify(check));
  if (!check.stable || !check.answerMatches || check.misses || check.unusedModelCalls) {
    failed = true;
    console.error("The tape did not replay to the same run. It was not saved.");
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
