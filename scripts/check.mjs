// One command for the checks that need no browser and no key:
//   - every network's published JSON matches its HOCON source,
//   - the Trace Doctor's rules match the free check in doctor.js,
//   - every sample tape is a valid tape and holds nothing that looks like a key,
//   - no file in the repository carries a home-directory path, a loopback or
//     private IP address, or a key.
//
//   node scripts/check.mjs

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import { ROOT, SITE } from "./lib/harness.mjs";
import { checkTape, findSecrets } from "../site/tape/core.js";

const failures = [];
const node = (...args) => execFileSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// 1. Networks: the published JSON is what the HOCON source builds to.
const networks = [join(SITE, "trace_doctor.hocon")];
for (const demo of readdirSync(join(SITE, "demos"))) {
  for (const file of readdirSync(join(SITE, "demos", demo))) {
    if (file.endsWith(".hocon")) networks.push(join(SITE, "demos", demo, file));
  }
}
for (const hocon of networks) {
  const out = hocon.replace(/\.hocon$/, ".network.json");
  try {
    node("scripts/vendor/build_network.mjs", relative(ROOT, hocon), "--runtime", "site/runtime", "--out", relative(ROOT, out), "--check");
    console.log(`ok    network ${relative(SITE, out)}`);
  } catch (error) {
    failures.push(`network ${relative(SITE, out)} is out of date or invalid:\n${error.stdout || ""}${error.stderr || ""}`);
  }
}

// 2. The Trace Doctor and the free check agree.
try {
  node("scripts/build_doctor.mjs", "--check");
  console.log("ok    Trace Doctor rules match doctor.js");
} catch (error) {
  failures.push(`Trace Doctor rules: ${(error.stdout || "") + (error.stderr || "")}`.trim());
}

// 3. Sample tapes.
for (const file of readdirSync(join(SITE, "tapes")).filter((f) => f.endsWith(".tape.json"))) {
  const text = readFileSync(join(SITE, "tapes", file), "utf8");
  const check = checkTape(JSON.parse(text));
  if (!check.ok) failures.push(`tape ${file}: ${check.errors.join("; ")}`);
  else if (findSecrets(text).length) failures.push(`tape ${file}: holds something that looks like a key`);
  else console.log(`ok    tape ${file}`);
}

// 4. Repository hygiene, over the files git would commit.
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" })
  .split("\n").filter(Boolean).filter((f) => !/\.(woff2?|png|jpe?g|ico|gif|webp)$/i.test(f) && existsSync(join(ROOT, f)));
// The vendored runtime and its scripts are upstream code (see NOTICE): they
// allow loopback addresses for local development, which is not ours to change.
const UPSTREAM = /^(site\/runtime|scripts\/vendor)\//;
const PATTERNS = [
  ["a home-directory path", /(^|[\s"'`(=])\/(home|Users)\/[A-Za-z0-9._-]+/],
  ["a loopback IP address", /\b127\.0\.0\.1\b/, UPSTREAM],
  ["a private IP address", /\b(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/],
];
let dirty = 0;
for (const file of files) {
  const text = readFileSync(join(ROOT, file), "utf8");
  const lines = text.split("\n");
  for (const [what, pattern, except] of PATTERNS) {
    if (except?.test(file)) continue;
    const at = lines.findIndex((line) => pattern.test(line));
    if (at >= 0) {
      dirty++;
      failures.push(`${file}:${at + 1} has ${what}`);
    }
  }
  if (findSecrets(text).length) {
    dirty++;
    failures.push(`${file} holds something that looks like a key`);
  }
}
if (!dirty) console.log(`ok    ${files.length} files: no home paths, private addresses or keys`);

if (failures.length) {
  console.error("\n" + failures.map((f) => "FAIL  " + f).join("\n"));
  process.exit(1);
}
console.log("\nAll checks passed.");
