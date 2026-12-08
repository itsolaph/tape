import { readFileSync, readdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const SITE = join(ROOT, "site");

export function sampleTapes() {
  const dir = join(SITE, "tapes");
  return readdirSync(dir).filter((f) => f.endsWith(".tape.json")).sort()
    .map((file) => ({ file, tape: JSON.parse(readFileSync(join(dir, file), "utf8")) }));
}

export function tape(name) {
  return JSON.parse(readFileSync(join(SITE, "tapes", name + ".tape.json"), "utf8"));
}

// A minimal trace in the runtime's export shape.
export function trace(events) {
  return { generatedAt: 0, events };
}
