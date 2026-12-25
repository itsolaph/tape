# TAPE

[![TAPE: replay verified](https://itsolaph.github.io/tape/badge-replay-verified.svg)](https://itsolaph.github.io/tape/)


Record one session of an agent network into a file, replay it with no API key,
diff two recordings after the network changes, and ask the Trace Doctor which
limit cut a run short.

TAPE is a static site for the open agentic web (MVP profile 0.3). Its networks
are data files, the runtime runs in the visitor's browser, and a key is only
needed to record a new session.

## Why

On the open agentic web a network calls partner networks from the visitor's
browser. Two runs of the same question make different model calls, in a
different order, against partners that may have changed since. A run that
went wrong cannot be shown to anyone else, and a change to a network cannot be
checked against the run before it.

The runtime also holds each message to fixed limits: 4 partner calls, 1 call
per partner, 24 agent invocations and 90 seconds. A call past a limit is
refused with one sentence inside a tool result, the run goes on without it, and
the answer quietly gets worse.

## What it does

- **Record.** Every request of one session goes on the tape: each model call
  of every agent, local and partner, with its full request and streamed
  response, and every network file the runtime read. Tokens and cost per call
  come from the router's own usage report.
- **Replay.** The tape answers every request from the file, in any order the
  browser sends them, with no key and no network. A replay checks itself: the
  run's transcript digest must equal the one recorded, every recorded model call
  must be used once, and no request may miss.
- **Diff.** Two tapes of the same question, before and after a change, compared
  call by call: model calls, partner calls, tokens, cost, limits hit, and the
  answer word by word.
- **Trace Doctor.** A rule check, free and without a model, reads a tape and
  names each limit it hit, the call that hit it and the change that avoids it.
  The Trace Doctor network gives the same advice as an agent other sites can
  call; its knowledge is generated from the same rules.
- **Partial answers, labelled.** The demo network starts its answer with
  "Partial answer:" and names what is missing when a partner call was skipped.

## How replay works

The site registers a service worker. During a session it sits in front of the
model router and the network files:

- Recording passes each request to the network and keeps a copy of the request
  and the response. Request headers are never kept, so the key never reaches a
  tape; the tape is also scanned for credentials before it is saved.
- Replay points the runtime at a router address on the site itself
  (`tape/v1`). The service worker answers from the tape.
- Requests are matched by content, not by position. The key of a model call is
  a hash of its request body with keys sorted and the site's own address
  replaced by `{site}/`, so a tape recorded on one host replays on any other.
  Parallel calls arrive in a different order on every run; each still gets its
  own recorded answer.
- Each recorded model call is served at most once. A file may be read again.
- The transcript digest is a hash of the run's span tree in start order, with
  times, ids and router addresses removed. Two runs with the same digest made
  the same calls with the same results. Short previews are left out too: the
  runtime cuts them to a fixed length while they still hold the real address,
  so where the cut falls depends on how long the host name is. The full text
  they repeat is already in the transcript.

## Try it

Requirements: Node.js 20 or later.

```sh
npm install
npm run serve        # then open http://localhost:4173/
```

The page plays the sample tapes in the black band: pick a tape, press Play,
and the waterfall fills in as each recorded call is answered from the file.
The check under it compares the replay with the recording. Below it you can
compare two tapes, ask the Trace Doctor about a tape, record your own with your
own key, or open a tape file someone sent you.

## Record a new tape

Recording needs a key for an OpenAI-compatible router. The recorder reads it from
the environment, keeps it in browser memory for one session, and replays the
tape once with no key before it saves anything.

```sh
OPENROUTER_API_KEY=... npm run record -- garden
```

Demos: `garden` (the planner and its two partners), `garden-v2` (the same
question after a change that hits the one-call-per-partner limit) and `doctor`
(the Trace Doctor explaining that limit). Tapes are saved in `site/tapes/`.

## Tests

```sh
npm test             # unit tests: keys, router, digest, diff, doctor rules, sample tapes, networks
npm run test:e2e     # every sample tape replayed in Chromium and Firefox, and the deck driven like a visitor
npm run check        # networks match their sources, doctor rules match, tapes valid, no keys or local paths
npm run test:live    # with OPENROUTER_API_KEY set: record in the page, download, replay elsewhere with no key
```

The end-to-end tests run with no key and serve the site without its demo
folder, so no partner site exists. Each tape is replayed on two servers whose
addresses differ in length, as a recorded tape and the site that plays it
usually do. A replay passes only if it reproduces the recorded transcript
digest and answer, and the server log shows no model call, no partner request
and no Authorization header. The first run needs
`npx playwright install chromium firefox`.

If the canonical transcript changes shape, `npm run redigest -- site/tapes/*.tape.json`
recomputes the stored digests. It only rewrites a tape whose replay still
answers every recorded call and gives the recorded answer.

## Tape format (`tape/1`)

A tape is one JSON file:

| Field | What it holds |
| --- | --- |
| `session` | site, network, question, runtime commit, model |
| `entries` | one per request: kind (`llm` or `get`), url, exact and loose key, request body, response status, type and body, start and end time |
| `timeline` | the run's spans for the waterfall: agent, model call, tool, partner call, limit notes |
| `transcript` | the canonical transcript lines and their SHA-256 digest |
| `answer`, `error` | how the session ended |
| `consent` | the visitor's decisions on partner calls, replayed in order |
| `summary` | model calls, partners, tokens, cost |

## Layout

```
site/                 the static site
  index.html          the deck
  sw.js               the recording and replaying router
  tape/               format, keys, router index, session, diff, doctor, timeline
  tapes/              sample tapes
  trace_doctor.*      the Trace Doctor network
  agent-manifest.json the site's manifest (MVP profile 0.3)
  demos/              a garden planner network and two partner sites
  runtime/            the open agentic web browser runtime (Apache-2.0)
  fonts/              IBM Plex Sans and Plex Mono (SIL Open Font License)
scripts/              recorder, checks, rule generator, test harness, vendored tools
test/                 unit, end-to-end and live (key needed) tests
```

## Limits

- A tape replays the run it recorded. If the network files change, the
  requests change and the replay reports misses; record again and diff.
- Matching needs the same request body. A different model name or system prompt
  is a different request.
- Partner calls that go to a partner's own MCP endpoint, not through the
  visitor's model router, are recorded only if the browser can reach them.

## License

MIT for TAPE's own code (see `LICENSE`). The runtime and the vendored tools are
Apache-2.0 (see `NOTICE`). The IBM Plex fonts are under the SIL Open Font
License 1.1 (`site/fonts/OFL.txt`).

## Record any public agentic website & CLI tooling

- **Record by URL:** In the Record section, choose *Any public agentic website (by URL)*, paste any Profile 0.3 site URL (with CORS-open `agent-manifest.json`), click **Check site** to inspect its manifest and router host, then record and verify an offline `.tape.json` file.
- **Diff local tapes in browser or CI:** Load any two `.tape.json` files directly in the Diff section, or run the bundled CLI:

```bash
npm run diff -- site/tapes/garden.tape.json site/tapes/garden-v2.tape.json --markdown --fail-on-limit
npm run doctor -- site/tapes/garden-v2.tape.json
node scripts/tape-cli.mjs check site/tapes/*.tape.json
```

See [docs/TAPE.md](docs/TAPE.md) for the `tape/1` format specification.

## What's new in TAPE v2

- **Hall of Tapes (real directory sites, 100% offline):** Bundled, SHA-256 verified recordings of live Open Agentic Web directory sites — including [Open Docent](https://itsolaph.github.io/tape/?tape=open-docent) (3 cross-origin museum collection nodes), [Deadline Desk](https://itsolaph.github.io/tape/?tape=deadline-desk), and [Speciate](https://itsolaph.github.io/tape/?tape=speciate) — each playable offline with zero API key via shareable `?tape=` URLs.
- **Mozilla Otari router + Freeze Partners, Swap Model:** Select Mozilla Otari (`https://api.otari.ai/api/v1` or `https://eu.api.otari.ai/api/v1`), OpenRouter, or any custom OpenAI-compatible router. In **Freeze partners, swap model** mode, partner site responses remain 100% frozen from a base `.tape.json` while only LLM calls go live to the new router/model — producing a standalone `.tape.json` and opening the Before/After Diff automatically (see the bundled `Deadline Desk` `gpt-4o-mini` → `gpt-4.1-mini` swap pair).
- **Live Second-Origin Caller to Trace Doctor:** An independent HTTPS origin ([raw.githack.com/itsolaph/tape/main/caller/index.html](https://raw.githack.com/itsolaph/tape/main/caller/index.html), source in `caller/`) discovers and calls `https://itsolaph.github.io/tape/agent-manifest.json` (`trace_doctor`) across origins.
- **Reusable GitHub Action (`.github/actions/tape-check`):**

```yaml
- uses: itsolaph/tape/.github/actions/tape-check@main
  with:
    tape: tapes/after.tape.json
    baseline: tapes/before.tape.json
    fail-on-limit: "true"
```
