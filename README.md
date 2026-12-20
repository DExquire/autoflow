# autoflow

A small workflow engine for the kind of integration work that usually lives in
n8n or Make: a webhook arrives, data gets reshaped, an API is called, an AI
agent decides something, and all of it has to survive the API being down and
the webhook being delivered three times.

Node 22, TypeScript, 70 tests, no framework beyond Express for the one HTTP
endpoint.

```
npm install
npm test
npm run typecheck
npm run demo
```

## What the demo shows

```
1. a qualified lead
   qualify  ok       attempts=1
   enrich   ok       attempts=1
   shape    ok       attempts=1
   crm      ok       attempts=2
   -> succeeded, crm called 2x (first one 503'd)

2. the same delivery again
   -> succeeded, deduplicated=true, crm still 2x

3. a lead that does not qualify
   -> succeeded, halted at "qualify", 1 step ran
```

A lead comes in, gets qualified by a gate, enriched by an agent that calls a
lookup tool, reshaped for the CRM, and posted. The CRM returns 503 the first
time and the step retries. The same delivery is then replayed and does
nothing. A lead under the threshold stops at the gate without touching
anything downstream.

## The pieces

**Engine** — runs steps in order, retries what is worth retrying, records
every attempt and every log line. Sequential on purpose: these workflows
create records in somebody's CRM and message real customers, and the order is
part of the contract.

**Nodes** — `http`, `transform`, `branch`, `agent`. Each returns a typed
result rather than throwing, so the engine can tell a permanent failure from
a temporary one.

**Webhook receiver** — HMAC signature verification, then idempotency, then
work. In that order: verifying first means an unsigned request never reaches
the engine; deduplicating before running means a provider's retry storm costs
one run instead of six.

**Reports** — success rate, p50 and p95 duration, which step fails most often,
and which steps pass only after a retry.

## Decisions worth explaining

**Signatures are checked in constant time, over a signed timestamp.** A plain
`===` leaks, through how long it takes to fail, how much of the signature was
right. And without the timestamp inside the HMAC, anyone who captures one
valid request can replay it forever with a signature that stays valid.

**Idempotency holds in-flight work, not just finished work.** Two copies of
the same delivery arriving in the same second would both pass a "have I seen
this?" check. The second one waits on the first one's promise instead.

**A failed run is not remembered as done.** Whatever broke may have been
transient, so the provider's next retry is allowed through. Only successes
are cached.

**4xx is never retried.** A 400 is a bad request and a 401 needs a new token.
Sending either again three times changes nothing except the rate-limit
counter.

**Agents get a whitelist and a turn ceiling.** The model names a tool; if it
is not in the list, the step fails. And a model that keeps calling the same
tool will do so until something stops it — an unbounded loop against a paid
API is an expensive way to learn that.

**p95, not the mean.** Ninety-nine runs at 200ms and one 30-second timeout
average out to 498ms, which is a lie about what anyone experienced. There is
a test that pins exactly this.

## Two bugs the tests caught

**The retry counter was fiction.** On a permanent failure the engine broke out
of the attempt loop but still reported `attempts: maxAttempts`. So a step that
failed once and correctly gave up was recorded as having tried three times —
and the "which steps are flaky" report, whose whole job is to tell you where
to look, would have been quietly wrong.

**A closed gate did not actually gate anything.** `branchStep` was documented
as "carry on only when the condition holds", but a `skipped` result only
skipped that one step; the engine moved straight on to the next. An
unqualified lead would have sailed into the CRM anyway.

The fix was to separate two things that had been conflated: `skipped` means
this step did not apply, `halted` means stop the run here, successfully. The
engine now records which step halted a run, and `receiver.test.ts` has the
test that fails without it.

## Layout

```
src/engine/     engine, idempotency, shared types
src/nodes/      http, transform, branch, agent
src/webhook/    HMAC verification, Express receiver
src/store/      bounded run history
src/report/     success rate, percentiles, failure and flake ranking
bin/demo.ts     the runnable example above
tests/          70 tests across six suites
```

## What is deliberately missing

No database, no queue, no real LLM. The run store is in memory behind an
interface that a table would satisfy, and the agent takes a `Model` with one
method, so pointing it at a real API is a few lines. Adding Postgres and an
API key would make the repository longer without making the interesting parts
any clearer.
