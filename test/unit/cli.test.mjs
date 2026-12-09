import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { ROOT } from "./helpers.mjs";

const CLI = join(ROOT, "scripts/tape-cli.mjs");
const runCli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: "utf8" });

test("tape check accepts valid sample tapes", () => {
  const res = runCli("check", "site/tapes/garden.tape.json", "site/tapes/garden-v2.tape.json");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /ok\s+site\/tapes\/garden\.tape\.json/);
});

test("tape doctor exits 0 on a clean run and 1 when a limit was hit", () => {
  const clean = runCli("doctor", "site/tapes/garden.tape.json");
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /No limit was hit/);

  const limited = runCli("doctor", "site/tapes/garden-v2.tape.json", "--json");
  assert.equal(limited.status, 1);
  const doc = JSON.parse(limited.stdout);
  assert.ok(doc.hits.some((h) => h.rule === "one-call-per-partner"));
});

test("tape diff renders markdown and enforces --fail-on-limit", () => {
  const md = runCli("diff", "site/tapes/garden.tape.json", "site/tapes/garden-v2.tape.json", "--markdown");
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /\| Metric \| Before \| After \| Change \|/);
  assert.match(md.stdout, /New limit hit: 1 call per partner per message/);

  const gated = runCli("diff", "site/tapes/garden.tape.json", "site/tapes/garden-v2.tape.json", "--fail-on-limit");
  assert.equal(gated.status, 1);
});
