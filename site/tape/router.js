// router.js — which recorded response answers which request.
//
// Pure logic, shared by the service worker and the tests. A recorded model call
// is served at most once: parallel calls are matched by what they ask, never by
// the order they arrive in. A file (GET) may be served again, because the runtime
// can read the same manifest twice.

export class TapeIndex {
  constructor(entries = []) {
    this.entries = entries;
    this.byKey = new Map();
    this.used = new Set();
    this.lastFile = new Map();
    for (const entry of entries) {
      this._add(entry.key, entry);
      if (entry.looseKey !== entry.key) this._add(entry.looseKey, entry);
    }
  }

  _add(key, entry) {
    if (!this.byKey.has(key)) this.byKey.set(key, []);
    this.byKey.get(key).push(entry);
  }

  // keys: { key, looseKey }. Returns { entry, match } or null.
  // match is "exact", "loose" (same request once the host and the runtime's
  // per-page counters are set aside) or "repeat" (a file read again).
  take({ key, looseKey }, kind) {
    const tries = [["exact", key], ["loose", looseKey]];
    for (const [match, k] of tries) {
      const queue = this.byKey.get(k) || [];
      const entry = queue.find((e) => !this.used.has(e.id));
      if (entry) {
        this.used.add(entry.id);
        if (kind === "get") this.lastFile.set(k, entry);
        return { entry, match };
      }
    }
    if (kind === "get") {
      for (const [, k] of tries) {
        if (this.lastFile.has(k)) return { entry: this.lastFile.get(k), match: "repeat" };
      }
    }
    return null;
  }

  // Model calls on the tape that the replay never asked for.
  unusedModelCalls() {
    return this.entries.filter((e) => e.kind === "llm" && !this.used.has(e.id)).map((e) => e.id);
  }
}

// Which requests belong to a recorded session: model calls, and the files the
// runtime reads to build a network (manifests, network files, links) from any
// site, the deck's own included. Demo sites under demos/ and other origins are
// recorded whole. The deck's page, scripts and runtime are never recorded.
const NETWORK_FILE = /\/(agent-manifest\.json|links\.json|[^/]+\.network\.json|[^/]+\.hocon)$/;

export function isSessionRequest({ method, url, scope }) {
  const m = String(method).toUpperCase();
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(u.protocol)) return false;
  if (m === "POST" && /\/chat\/completions\/?$/.test(u.pathname)) return true;
  if (m !== "GET") return false;
  const href = u.href.split("#")[0];
  if (!href.startsWith(scope)) return true;
  if (href.startsWith(scope + "demos/")) return true;
  return NETWORK_FILE.test(u.pathname);
}
