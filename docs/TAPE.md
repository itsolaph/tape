# The `tape/1` Format Specification

A `.tape.json` file captures one complete agent-network turn so any browser can replay it without an API key, without live partner sites, and with a deterministic transcript digest.

## Top-level schema

```json
{
  "format": "tape/1",
  "title": "Short label for the session",
  "note": "",
  "session": {
    "site": "{site}/demos/garden/",
    "network": "garden_planner",
    "query": "When should I sow bush beans in zone 6?",
    "recordedOn": "2026-12-09",
    "runtime": "agentic-web@84e1350",
    "model": "openai/gpt-4o-mini"
  },
  "answer": "Final answer string or null on error",
  "error": null,
  "consent": [{ "peer": "{site}/demos/almanac/", "decision": "allow" }],
  "transcript": {
    "digest": "<64-char sha256 hex>",
    "lines": ["agent garden_planner", "  model_call openai/gpt-4o-mini"]
  },
  "timeline": [],
  "stats": { "runMs": 9012 },
  "summary": {
    "modelCalls": 8,
    "files": 9,
    "partners": ["{site}/demos/almanac/"],
    "promptTokens": 2610,
    "completionTokens": 185,
    "costNano": 504000,
    "elapsedMs": 9012
  },
  "entries": []
}
```

## Entry format & request keying

Each item in `entries` records one HTTP exchange intercepted by the service worker (`site/sw.js`):

- `id`: unique non-negative integer in arrival order.
- `kind`: `"llm"` (`POST .../chat/completions`) or `"get"` (manifest, network JSON, `links.json`, or partner assets).
- `method`, `url`: HTTP method and host-normalized URL.
- `key`, `looseKey`:
  - For `"get"`: `GET <normalized-url>` (fragment stripped). GET entries may be served repeatedly (`match: "repeat"`).
  - For `"llm"`: `"LLM " + sha256(normalizeHost(stableJson(requestBody)))`. `looseKey` additionally normalizes per-page runtime counters (`cruse-N`, `CRUSE presentation turn: sN`) so replaying a second session in the same tab still matches.
  - Each recorded `"llm"` entry is consumed at most once from a per-key queue, so parallel tool calls arriving in a different order still match deterministically.
- `request`: canonical JSON body for `"llm"`, `null` for `"get"`.
- `response`: `{ status, contentType, body }` with host placeholders applied.
- `startMs`, `endMs`: milliseconds since the session was armed.

## Host portability

Strings belonging to the recording deck's own origin are stored with three placeholders:

- `{site}/` -> the deck's base URL (always trailing slash)
- `{origin}` -> scheme + host + port
- `{host}` -> host + port

External agentic websites recorded by URL keep their real `https://` origin in `session.site` and in `entries[].url`, and are replayed entirely from the tape offline.

## Security & credential invariants

1. Request headers are never stored in `entries` and never included in keys, so `Authorization: Bearer ...` keys cannot enter a tape.
2. Before download or CLI acceptance, the serialized JSON is scanned for the visitor's session key and common provider key prefixes and bearer/authorization header fields. Any hit rejects the tape.
3. Tape text is always rendered as DOM text nodes, never HTML.

## Transcript digest

`transcript.digest` is the SHA-256 hex digest of the canonical span tree (`canonicalTranscript`) serialized with sorted object keys:

- Drops timing fields (`t`, `wall`, `startedAt`, `durationMs`, `seq`), span IDs (`id`, `parent`, `phase`), route metadata (`endpoint`, `routerHost`, `keySource`, `streamChunk`), and fixed-length preview fields (`preview`, `resultPreview`, `answerPreview`, `responsePreview`) whose truncation point would otherwise depend on host-name length.
- Replaying the same tape on any host or in Chromium vs Firefox must reproduce `transcript.digest` with zero misses and zero unused model calls.

## CLI usage

```bash
# Validate schema and scan for credentials
npx tape check site/tapes/garden.tape.json

# Run Trace Doctor limit checks (exits 1 if a Profile 0.3 limit was hit)
npx tape doctor site/tapes/garden-v2.tape.json

# Compare two tapes in terminal, PR Markdown, or JSON (optional CI gate)
npx tape diff site/tapes/garden.tape.json site/tapes/garden-v2.tape.json --markdown --fail-on-limit
```
