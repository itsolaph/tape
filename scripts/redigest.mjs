// Recompute the transcript digest of tapes after the canonical transcript
// changes shape. A tape is only rewritten when a replay with no key, on a
// server without the partner sites, answers every recorded model call, misses
// nothing and gives the recorded answer: the run is the recorded run, so only
// the way it is summed up changed.
//
//   node scripts/redigest.mjs site/tapes/garden.tape.json [more tapes]

import { readFileSync, writeFileSync } from "node:fs";
import { serve, launch, openDeck, freeShortPort } from "./lib/harness.mjs";

const files = process.argv.slice(2);
if (!files.length) {
  console.error("Usage: node scripts/redigest.mjs <tape.json> [more tapes]");
  process.exit(2);
}
delete process.env.OPENROUTER_API_KEY;

const server = await serve({ without: ["demos"], port: await freeShortPort() });
const browser = await launch("chromium");
let failed = false;
try {
  for (const file of files) {
    const tape = JSON.parse(readFileSync(file, "utf8"));
    const { context, page } = await openDeck(browser, server.base);
    const check = await page.evaluate(async (tape) => {
      const s = await import("./tape/session.js");
      const result = await s.runSession({ mode: "replay", tape, speed: 0 });
      const v = await s.verifyReplay(tape, result);
      return { ...v, error: result.error };
    }, tape);
    await context.close();
    const same = check.answerMatches && !check.misses && !check.unusedModelCalls && !check.error;
    if (!same) {
      failed = true;
      console.error(`${file}: the replay is not the recorded run, so the digest was left alone.`, JSON.stringify({ ...check, lines: undefined }));
      continue;
    }
    if (check.digest === tape.transcript.digest) {
      console.log(`${file}: digest unchanged (${check.digest.slice(0, 12)})`);
      continue;
    }
    const before = tape.transcript.digest;
    tape.transcript = { ...tape.transcript, digest: check.digest, lines: check.lines };
    writeFileSync(file, JSON.stringify(tape, null, 2) + "\n");
    console.log(`${file}: ${before.slice(0, 12)} -> ${check.digest.slice(0, 12)}`);
  }
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
