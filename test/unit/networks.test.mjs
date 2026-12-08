import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ROOT, SITE } from "./helpers.mjs";

function find(dir, pattern, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (name === "runtime" || name === "node_modules") continue;
    if (statSync(full).isDirectory()) find(full, pattern, out);
    else if (pattern.test(name)) out.push(full);
  }
  return out;
}

const hocons = find(SITE, /\.hocon$/);

test("every network source has a built, current network file", () => {
  assert.ok(hocons.length >= 5);
  for (const file of hocons) {
    const out = execFileSync(process.execPath, [join(ROOT, "scripts/vendor/build_network.mjs"), relative(ROOT, file), "--runtime", "site/runtime", "--check"], { cwd: ROOT, encoding: "utf8" });
    assert.match(out, /OK/, relative(ROOT, file));
  }
});

test("the Trace Doctor agent knows the same rules as the free check", () => {
  execFileSync(process.execPath, [join(ROOT, "scripts/build_doctor.mjs"), "--check"], { cwd: ROOT, encoding: "utf8" });
});

test("every manifest names a network file that exists and runs static", () => {
  for (const file of find(SITE, /^agent-manifest\.json$/)) {
    const m = JSON.parse(readFileSync(file, "utf8"));
    const dir = join(file, "..");
    assert.equal(m.deployment?.mode, "static", file);
    assert.equal(m.llm_router?.mock, false, file);
    for (const net of m.networks) {
      const hocon = readFileSync(join(dir, net.hocon), "utf8");
      assert.equal(JSON.parse(hocon).tools[0].name, net.front_man, file);
      assert.ok(net.sample_queries?.length, `${file} has no sample query`);
    }
  }
});

test("partner references point at demo sites that exist", () => {
  for (const file of hocons) {
    const doc = JSON.parse(readFileSync(file, "utf8"));
    for (const agent of doc.tools) {
      for (const ref of agent.tools || []) {
        if (!ref.startsWith("/")) continue;
        const folder = join(SITE, ref.split("/").slice(0, -1).join("/"));
        const m = JSON.parse(readFileSync(join(folder, "agent-manifest.json"), "utf8"));
        assert.ok(m.networks.some((n) => n.name === ref.split("/").pop()), ref);
      }
    }
  }
});
