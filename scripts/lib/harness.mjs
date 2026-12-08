// harness.mjs — serve a copy of the site and open it in real browsers.
// Shared by the recorder and the end-to-end tests.

import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const SITE = join(ROOT, "site");
const SERVER = join(ROOT, "scripts/vendor/serve_site.mjs");

export function freePort() {
  return new Promise((done, fail) => {
    const probe = net.createServer();
    probe.once("error", fail);
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });
}

// Serve the site, or a copy of it. without: top-level folders to leave out of
// the copy (the e2e tests leave out demos/, so no partner site can answer).
// A free port with four digits. The usual free port has five, so a check that
// replays on this one runs under a host name of a different length, which is
// how a tape meets the world: recorded on one host, played on another.
export async function freeShortPort() {
  for (let i = 0; i < 50; i++) {
    const port = 4000 + Math.floor(Math.random() * 5000);
    const free = await new Promise((done) => {
      const probe = net.createServer();
      probe.once("error", () => done(false));
      probe.listen(port, "localhost", () => probe.close(() => done(true)));
    });
    if (free) return port;
  }
  throw new Error("No free four-digit port.");
}

export async function serve({ without = [], log = false, port: wanted = 0 } = {}) {
  let folder = SITE;
  let scratch = null;
  if (without.length) {
    scratch = mkdtempSync(join(tmpdir(), "tape-site-"));
    folder = join(scratch, "site");
    cpSync(SITE, folder, {
      recursive: true,
      filter: (src) => !without.some((name) => src === join(SITE, name) || src.startsWith(join(SITE, name) + "/")),
    });
  }
  const port = wanted || (await freePort());
  const logFile = log ? join(scratch || mkdtempSync(join(tmpdir(), "tape-log-")), "requests.jsonl") : null;
  const args = [SERVER, folder, "--port", String(port)];
  if (logFile) args.push("--log", logFile);
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const base = `http://localhost:${port}/`;
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(base + "agent-manifest.json");
      if (res.ok) break;
    } catch {
      // not up yet
    }
    if (child.exitCode !== null) throw new Error("The site server stopped: " + output);
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    base,
    folder,
    requests() {
      if (!logFile || !existsSync(logFile)) return [];
      return readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    },
    async close() {
      child.kill();
      await new Promise((r) => (child.exitCode !== null ? r() : child.once("exit", r)));
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    },
  };
}

export async function launch(name) {
  const pw = await import("playwright");
  const browser = await pw[name].launch();
  return browser;
}

// A fresh profile with the deck open and its router connected.
export async function openDeck(browser, base) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (err) => problems.push(String(err)));
  await page.goto(base);
  await page.evaluate(async () => {
    const session = await import("./tape/session.js");
    await session.connectRouter();
  });
  return { context, page, problems };
}
