# Request resume

A turn that loses its model request to a timeout does not have a problem worth
ending. The usual cause is a provider that is briefly unavailable, and the usual
outcome is that every conversation using that provider and model stops at the
same moment — you come back to several chats all reading `This turn failed`.

This plugin watches the cause rather than the symptoms. It groups failed turns
by their `provider` and `model`, keeps one availability probe per route, and
when that route answers again it presses Continue on every conversation waiting
on it. Fifty chats stuck on one dead route cost one probe and recover together.

It also resumes turns a restart orphaned. Those never failed, so no probe is
needed and the Continue rule does not apply; they are continued with a short
message instead.

## How it works

1. **Notice.** A turn ending with a retryable failure (`TIMEOUT`, `TRANSPORT`,
   `SERVER`, `RATE_LIMIT`, `STREAM_CLOSED`, `EMPTY_RESPONSE`) is recorded under
   its route, read from the Session's own request header. Nothing is retried in
   the failed turn; it ends with its error, as it would without the plugin.
2. **Probe once per route.** The route gets one probe loop, no matter how many
   conversations are waiting. A probe is a one-token request to that exact
   provider and model, so it proves the route works rather than guessing from
   metadata. The first waits `initialProbeDelayMs`, then the wait doubles up to
   `maxProbeDelayMs`.
3. **Continue everything waiting.** When a probe succeeds, every conversation
   on that route receives Continue — the Session controller's own `prompt` with
   empty content, exactly what the button sends. That reuses the controller's
   eligibility rule and its Agent resume path, so a chat closed days ago comes
   back with its own preset.

Conversations are spaced by `resumeIntervalMs` after a recovery, so a backlog
does not arrive at the provider as one burst.

## What counts as stuck

The plugin watches exactly the failures the Harness itself offers Continue for.
Permanent failures are never watched, because a probe cannot fix them: bad
credentials, refused requests, an exhausted plan, a context window that will not
fit, an unavailable model. A probe that fails with one of those stops the watch
immediately instead of waiting out the budget.

A route that recovers and immediately fails again is the other half of that
promise: route budgets reset with each run, so without a separate limit one
conversation on a flapping route would be continued forever. A conversation is
therefore continued at most `maxResumesPerSession` times inside
`sessionResumeWindowMs`; after that it keeps its failed turn and a completed
turn gives it a fresh budget.

A conversation leaves the list as soon as anything else happens to it: a
completed turn, a cancellation, or your own Continue. The controller would
refuse a second continuation anyway; this keeps the plugin from collecting stale
entries. When a route's budget runs out — `maxProbes` or `maxProbeWaitMs` — the
watch stops and its conversations keep their failed turn, exactly as without the
plugin.

## Looking for failures on a timer

Live turns are noticed as they fail. To catch the ones a live listener can miss —
a failure during a plugin reload, or one that happened just before it loaded —
the plugin also looks around on a timer: every `rescanIntervalMs` (30 seconds by
default; `0` disables it).

A look is cheap by design:

- **Recently active only.** A Session counts when the controller reports it
  moved inside `recentActiveMs` (15 minutes) and is not mid-turn. A conversation
  that has not moved cannot hold a new failure.
- **Only the last few events.** The plugin reads the tail of the log —
  `tailEvents` events, six by default — and decides from the last `turn/end` it
  finds there. It never walks a whole log.
- **Once per movement.** Each Session is remembered by its last activity stamp,
  so a chat that has not changed is not read again on the next pass. A failed
  Conversation is attempted once per failure, so a refused Continue is not
  retried every 30 seconds.

When a failure is found, its route joins the normal probe loop, so a chat that
failed while the plugin was not watching is still resumed.

A restart orphans a turn without any failure: the process stops, and the log
either has no ending at all or is closed afterwards as `interrupted`. The
controller offers no Continue for that, because its rule accepts only a
retryable failure. The startup sweep therefore sends `interruptedText` as a
normal user message — what the person would have typed — on the Session's own
preset, spaced by `resumeIntervalMs`. Every other ending was a decision and is
never resumed: a completed turn, a cancellation, a blocked turn, or a fork.
Set `resumeInterrupted: false` to leave interrupted turns alone.

At startup one deeper pass runs first: it reaches back `sweepDays` (3 days),
reads up to `sweepLookbackEvents` events from each log so a Session with no live
Agent still has its request header in view, and is bounded by
`sweepMaxSessions` and `sweepMaxMs`. A route that is healthy again is continued
immediately. Set `sweepOnStart: false` to start with a clean slate.

Both passes read stored logs through `ctx.sessionPersistence` and list Sessions
through the Session controller, so no extra query backend is needed.

## Configuration

Every setting lives in the plugin row, and the defaults in `cordis.patch.yml`
are the defaults here. A profile patch that names the `request-resume` row
replaces the whole `config` map, so restate the keys you need.

| Setting | Default | Meaning |
| --- | --- | --- |
| `resumeCodes` | `TIMEOUT`, `TRANSPORT`, `SERVER`, `RATE_LIMIT`, `STREAM_CLOSED`, `EMPTY_RESPONSE` | Failures that leave a conversation worth continuing. |
| `initialProbeDelayMs` | `5000` | Wait before a route's first probe. |
| `maxProbeDelayMs` | `300000` | Cap on that wait; each later probe doubles it up to here. |
| `maxProbeWaitMs` | `7200000` | Stop watching a route after this long. `0` disables the window. |
| `maxProbes` | `60` | Stop watching a route after this many probes. |
| `probeTimeoutMs` | `30000` | Deadline for one probe request. |
| `probeText` | `ping` | Text of the probe request. |
| `probeMaxTokens` | `1` | Output-token ceiling of the probe. |
| `resumeIntervalMs` | `1000` | Spacing between Continues after a recovery. |
| `maxResumesPerSession` | `2` | Continues one conversation may receive inside the window. |
| `sessionResumeWindowMs` | `3600000` | Window for that count. `0` never expires it. |
| `sweepOnStart` | `true` | Look for conversations left failed by an earlier run. |
| `resumeInterrupted` | `true` | Also continue turns a restart orphaned. |
| `interruptedText` | `The Harness restarted during this turn. Continue from where you stopped.` | Message that continues an interrupted turn. |
| `sweepDays` | `3` | How old such a failure may be. |
| `rescanIntervalMs` | `30000` | How often to look for new failures. `0` disables the timer. |
| `recentActiveMs` | `900000` | A timer pass only considers Sessions that moved inside this window. |
| `tailEvents` | `6` | Events read from the end of a log during a timer pass. |
| `sweepLookbackEvents` | `300` | Events read from the end of a log at startup. |
| `sweepMaxSessions` | `200` | Most Session logs one pass reads. |
| `sweepMaxMs` | `15000` | Time budget for one pass. |
| `diagnosticsFile` | empty | Path for a JSON-lines trace of what the plugin did. Empty disables it. |

A longer outage recovery, with a tighter request cap:

```yaml
- id: request-resume
  name: '@undernapse/dsh-request-resume'
  config:
    initialProbeDelayMs: 10000
    maxProbeDelayMs: 600000
    maxProbeWaitMs: 21600000
    maxProbes: 40
```

## Where it hooks in

- `session/event` for `turn/end`, on the Host, so every live Session is covered
  whether or not its chat is open, and a timer for the tail-scan above.
- `ctx.llm.stream()` for the probe: a provider-neutral one-shot request that
  never reaches a Session log and never becomes a message.
- `ctx.sessionController.prompt()` for the Continue, the same call the interface
  makes, so eligibility and Agent resume stay owned by that controller.

For a stored log it reads through `SessionPersistence.open(id, 'read')` and
`SessionHandle.read(offset, length)` with an offset pinned to the tail, rather
than replaying the log: only the last few events are examined. It deliberately
does not use the query service's `filterEvents`, which returns only semantic
documents — `turn/end` and `request/header` carry no text, so a text search
never returns them and a scan built on it silently finds nothing.

The plugin declares `llm`, `sessionController`, and `sessions` as required
services, so it stays inactive in a profile that has no Session controller
rather than failing on first use.

## Seeing what it did

Set `diagnosticsFile` to a path and the plugin appends one JSON line per
decision: the failures it found and their routes, each probe and its outcome,
and each Continue that was accepted or refused. That is the quickest way to
answer "why didn't my chat resume" on a Host whose log output is not captured
anywhere. Leave it empty to write nothing.

## Install

From this directory:

```sh
dsh plugin --profile <profile> add file:"$PWD"
```

or install the directory as a bundle through the plugin manager
(`install_bundle` with the absolute package path). The bundle patch inserts the
row `request-resume`; nothing else in the profile needs to change.

## Test

```sh
node --test test/
```

`test/watch.test.mjs` covers configuration, the failure set, the probe schedule
and limits, and the grouping ledger. `test/plugin.test.mjs` runs the shipped
`apply` against a stand-in Host: it checks that one route with three stuck chats
costs a single probe and continues all three, that routes recover
independently, that a failing probe backs off, that a hopeless probe or an
exhausted budget stops the watch, that a later completed turn drops a
conversation, that a refused Continue does not stop the rest, and that the
startup sweep handles old, completed, permanent, unreadable, and subagent
Sessions correctly.
