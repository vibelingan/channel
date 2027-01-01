# Site assistant and public knowledge (agent reference)

Facts an agent needs before changing or debugging the "Ask our AI" assistant on
supplychainsai.com. Each cost an investigation; read this first. Deploy
mechanics are in `docs/agents/cloudbase.md`.

## What runs where

- The widget on the site talks to **ai-bff**; **ai-worker** runs the model.
  Both are CloudRun services in the one CloudBase environment. They deploy by
  starting the workflow *Deploy AI CloudRun* by hand on `test`
  (`storage=docstore-serve`, `collection` = the `AI_DOCSTORE_NAMESPACE`
  variable), not by pushing `test`. While a chat collection is configured the
  workflow refuses a deploy tag (`ai-cloudrun-deploy-<date>-<n>` is the old
  PostgreSQL path); only the read-only `ai-cloudrun-deploy-inspect-*` tags
  still work.
- The worker reads company knowledge from the VibeKB server
  (`kb.supplychainsai.com/mcp`) with a **read-only key** (`VIBEKB_PUBLIC_API_KEY`,
  prefix `kbpub_`). That key is bound, on the KB server, to one workspace:
  `diversity-public`. A document is public exactly when it sits in that
  workspace; nothing on this side can widen it. Moving a document in or out
  takes effect at once.
- The KB searches the public workspace by meaning (embeddings and rerank
  through OpenRouter); every other workspace stays literal and sends nothing
  out. Design: `docs/ai-platform/PUBLIC-KNOWLEDGE-WORKSPACE.zh-CN.md`.

## Ask the live assistant without a browser

One conversation, several turns, event types per turn:

1. `POST {bff}/api/ai/conversations` with `{"locale":"en"}` and an `Origin:
   https://supplychainsai.com` header → `conversationId`, `credential`.
2. `POST …/conversations/{id}/messages` with `{"message", "idempotencyKey"}`
   and `Authorization: Bearer {credential}`.
3. `GET …/conversations/{id}/events` with `Last-Event-ID: <last sequence>`;
   read the stream until `final`, `error` or `run.failed`.

The BFF address is printed at the end of every deploy run ("AI BFF address").
A bare greeting ("Hello") is answered from fixed text without the model or the
knowledge base: if it comes back and a real question does not, the queue, the
worker and the database are fine and the fault is behind the worker. The
turn-scoped stream (`/api/ai/v2/…/events?turn=<idempotencyKey>`) also shows
each `tool.progress` action, which says how far a failed turn got.
Always test **at least four turns in one conversation**; single questions hid
the worst bug below for a day. For about a minute after a deploy the worker is
cold: runs queue and streams end empty. Wait, then test.

The browser widget keeps its conversation in `sessionStorage` under
`channel.ai.conversation.v1`; a reload continues the same conversation. Remove
that key to start clean.

## Replay with the real model, locally

`scripts/assistant-real-smoke.mts` drives the engine against the real model and
the public workspace through an SSH relay on the content machine; no key leaves
that machine.

```bash
ASSISTANT_SSH_CONFIG=<ssh config> ASSISTANT_SSH_HOST=<host alias> \
  node --experimental-transform-types scripts/assistant-real-smoke.mts
```

Node 22.13 needs `--experimental-transform-types` (plain strip-types rejects
the engine's parameter properties). Wrap `fetch` to log each call and the
model's raw text when a turn throws: that is how the blank reply was found.

## Symptoms seen, and what they were

| Visitor sees | Events | Cause | Fix |
|---|---|---|---|
| "I could not ground an answer" and the input box disappears, from about the third or fourth turn | `run.failed(transient)`, no knowledge call | In JSON mode the model returned only whitespace. Our own past replies were sent back as prose while the prompt demands one JSON object | Past assistant turns are sent as `{"kind":"answer","text":…}`; a blank reply is asked for again once (`7ca42d83`) |
| "Our team needs to confirm that detail" for a question the public documents answer (samples, lead time) | `final`, no citations | The model answered from general knowledge with no knowledge step; the publication gate refuses an answer that cites nothing | The engine looks the visitor's question up once and asks again (`ebd2c03c`) |
| A whole-sentence question finds nothing | search returns "无命中" | Literal search needs the exact words | Semantic search for the public workspace (KB side) |
| Real-model probe dies with `provider_request_rejected` | relay answers 502 | The relay only allowed `stream:false`; the engine streams | Relay accepts the streaming form (`a576091d`) |
| Every real question fails after about 4 s; "Hello" is still answered | `tool.progress(model_answer)`, then `run.failed(transient)` | The first attempt's model call threw. The job is retried 2 s later, the retry finds the run already marked running and closes it as failed ("reclaimed" in `worker.ts`), so the visitor always sees `transient` whatever the real error was | Read `outbox_attempt_failed` in the worker's log: `quota` is a 429 from the model provider, `invalid_request` a 401/403, `unavailable` anything else. With no `knowledge_search` step before the failure it is the model's own endpoint that refused the key, not the knowledge base (2026-12-29: `invalid_request` with `provider_request_rejected`, the same from the old and the new worker version). The log is in the CloudBase console under 云托管 → ai-worker → 日志; filter 日志全文 for `outbox_attempt_failed`. Then fix the model key or plan; the worker is fine. Fixed 2026-12-29 with a new key: see "Replace the model key" |
| Answers take a minute or more, or the stream ends without one, though the key works | `tool.progress(model_answer)`, 20 to 58 s of nothing, then `knowledge_search` | GLM thinks at length before every step unless told otherwise | `AI_MODEL_REASONING_EFFORT=high`, set with the GLM profile in `scripts/cloudrun-service-manifest.mjs`. Seven questions at once through the real engine: 3 to 25 s, all answered, against 23 to 94 s with one failure by default. `low` took 2 to 18 s but never answered "500 custom headphones? Free samples?" (0 of 5, `high` 4 of 5): it searched products instead. GLM-5.3 takes only `low`, `high` and `max`; `medium` is refused at random with a 400 (code 1210), and so is `thinking: disabled` |
| "I could not find a published product" for a product line the site sells (plush toys, gaming headsets) | `final`, product search, no cards | The catalog search matches the whole phrase as written, so the plural "plush toys" found 0 and "plush toy" 28 (2026-12-30) | `catalogSearchText` in `apps/ai-worker/src/product-workflow.ts` asks for the singular of the last word; a word of up to three letters must stand alone in the product's name. To check a phrase: `GET {catalog origin}/api/products?search=…` and read `data.total` |

When a turn fails, find out which of three it is before touching code: the
knowledge base (search it directly with the read-only key), the model (replay
and print its raw text), or the worker (cold start, deploy in progress).

## Replace the model key

The worker's key is the secret `AI_DOCSTORE_GLM_API_KEY` of the GitHub
environment `test`. Setting it changes nothing live: the worker gets it at the
next *Deploy AI CloudRun* run (about 35 minutes). GitHub never gives a secret
back, so save the owner's private copy in the same step. Check a new key with a
real `chat/completions` request before storing it, then ask the live assistant
real questions after the deploy; "Hello" proves nothing about the key.

## Database reads when nobody is chatting

Symptom: the CloudBase console shows database reads of the environment far
above what visitors could cause, flat around the clock.

- The worker finds work by asking the chat collection for due jobs. Every
  empty poll is one billed read, all day, so count pollers and pauses before
  suspecting traffic: reads a day = pollers × 86,400 ÷ pause in seconds.
- With the document-store credential configured, the BFF sends a signed
  wake hint to the private worker after it commits a job. The deploy reads
  the worker's internal address from CloudRun. The BFF checks that link
  every 30 seconds without touching the queue. Look for `workerWake: true`
  at the BFF's `/api/ai/readyz` and `worker_queue_window` in worker logs.
  Each five-minute record counts hints, empty checks and jobs claimed on
  that instance. It excludes failed attempts, SDK retries and other services.
- The pool checks on startup, drains due jobs, checks again on completion
  and wakes on hints or scheduled retries. With a working link the safety
  sweep is every 15 seconds (20 checks per five minutes per idle instance).
  When the link has never worked, or after 90 seconds without a signed
  request, it checks once a second. The store owns claims and cancellation.
- Before push, `c85e53bf` used a single poller per instance at 250 ms during
  a job and for two minutes afterwards, then every second (86,400/day).
  This is still the legacy path without the shared runtime credential.
- Up to `8e6be5c3` each of the `AI_WORKER_CONCURRENCY` loops polled on its
  own every 250 ms: 4 loops made 1.38 million reads a day. The console showed
  1.30–1.43 million a day from 2026-12-20, after the chat moved from
  PostgreSQL to the document database (30–90 thousand a day before).
- `AI_WORKER_POLL_MS` is read by the worker, but a deploy cannot set it: the
  manifest lists every variable and the deploy replaces all others.
- Not on an idle timer: `/readyz` reads one document per call, and the deploy
  configures no HTTP probe for it; the BFF's rate limits are two small
  transactions per request. While a question is being answered the worker
  checks its claim every 200 ms (2 reads), the BFF's event stream polls every
  250 ms (`AI_SSE_POLL_MS`, 1–2 reads) and the old pool also polled every 250 ms.
  The new wake path only changes the last of these three costs.
- One poll runs at a time. A poll that hangs holds up new questions until the
  store gives up on it (document store: 5 s, then one more try); answers
  already running go on. A poll that fails both tries is logged as
  `worker_iteration_failed`; one that succeeds on the second try leaves no
  line.
- A deploy does not stop the old polling at once. The previous worker version
  keeps its instance, keeps polling and keeps claiming questions after the
  new one has all traffic: on 2026-12-29 it still claimed one 8 minutes later
  and was gone 24 minutes later. The versions table goes on saying one
  instance for it; 实例详情 on that row shows whether one is left.
- The read rate shows the same day under 日志监控 → 运维监控 → 文档型数据库
  at 5-minute granularity (times in the browser's zone): about 4,600 reads
  per 5 minutes with the old loops, 415 in the first 5 minutes with only the
  new version running. The plan's usage page counts once a day.
- Cost, from the December 2026 usage page: 243,900 resource points for 12.18
  million database calls, about 0.02 a call. The old loops burned about
  27,600 points a day of a 330,000-point month; one idle instance polling every second costs
  about 1,700 a day.
- To measure without the cloud: the offline fixture in
  `scripts/chat-store-tests/fixture.mjs` runs the real driver and database
  SDK; wrap `engine.execute` and count `database.getDocument` calls whose
  query has `stream: 'jobs'`.
