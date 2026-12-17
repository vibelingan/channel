// Never accept an accidental switch to the other backend as a passing smoke.
const backend = process.env.AI_STORE_BACKEND ?? 'postgres';
if (!['postgres', 'docstore'].includes(backend)) throw new Error('Unknown AI_STORE_BACKEND');
const expectedIsolation = backend === 'docstore' ? 'snapshot' : 'read committed';
const baseUrl = (process.argv[2] ?? process.env.AI_BFF_URL ?? 'http://localhost:58080').replace(
  /\/$/,
  '',
);
// A redirect must never send a question or visitor credential to another host.
const request = (url, options) => fetch(url, { ...options, redirect: 'error' });

// Liveness and readiness are SEPARATE probes and assert different things.
// Liveness must not touch the database — a database blip restarting a healthy
// container makes the outage longer, not shorter — so the database contract is
// asserted against readiness, which is the probe that is allowed to fail.
const response = await request(`${baseUrl}/api/ai/healthz`, {
  signal: AbortSignal.timeout(10_000),
});
if (!response.ok) throw new Error(`AI BFF health returned HTTP ${response.status}`);
const payload = await response.json();
if (payload?.status !== 'live' || payload?.service !== 'channel-ai-bff') {
  throw new Error('AI BFF liveness contract mismatch');
}
if (payload?.database !== undefined) {
  throw new Error('AI BFF liveness must not report a database; that belongs on readiness');
}

const readyResponse = await request(`${baseUrl}/api/ai/readyz`, {
  signal: AbortSignal.timeout(10_000),
});
if (!readyResponse.ok) throw new Error(`AI BFF readiness returned HTTP ${readyResponse.status}`);
const readyPayload = await readyResponse.json();
if (
  readyPayload?.status !== 'ready' ||
  readyPayload?.service !== 'channel-ai-bff' ||
  readyPayload?.database?.database !== 'live' ||
  readyPayload?.database?.isolation !== expectedIsolation
) {
  throw new Error('AI BFF readiness contract mismatch');
}

const conversationResponse = await request(`${baseUrl}/api/ai/conversations`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ locale: 'en' }),
  signal: AbortSignal.timeout(10_000),
});
if (!conversationResponse.ok) {
  throw new Error(`AI BFF conversation returned HTTP ${conversationResponse.status}`);
}
const conversation = await conversationResponse.json();
if (!conversation?.conversationId || !conversation?.credential) {
  throw new Error('AI BFF conversation contract mismatch');
}

const messageResponse = await request(
  `${baseUrl}/api/ai/conversations/${conversation.conversationId}/messages`,
  {
    method: 'POST',
    headers: {
      authorization: `Bearer ${conversation.credential}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      message: process.env.AI_SMOKE_QUESTION ?? 'What is your MOQ?',
      idempotencyKey: crypto.randomUUID(),
    }),
    signal: AbortSignal.timeout(10_000),
  },
);
if (messageResponse.status !== 202) {
  throw new Error(`AI BFF message returned HTTP ${messageResponse.status}`);
}

const streamController = new AbortController();
// A deployed answer can take up to the worker's stream limit to arrive, so the
// deploy waits longer than the local default.
const streamTimeoutMs = Number(process.env.AI_SMOKE_STREAM_TIMEOUT_MS ?? 20_000);
const streamTimer = setTimeout(() => streamController.abort(), streamTimeoutMs);
try {
  const streamResponse = await request(
    `${baseUrl}/api/ai/conversations/${conversation.conversationId}/events`,
    {
      headers: {
        authorization: `Bearer ${conversation.credential}`,
        'last-event-id': '0',
      },
      signal: streamController.signal,
    },
  );
  if (!streamResponse.ok || !streamResponse.body) {
    throw new Error(`AI BFF stream returned HTTP ${streamResponse.status}`);
  }
  const reader = streamResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalSeen = false;
  while (!finalSeen) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() ?? '';
    for (const frame of frames) {
      const data = frame
        .split(/\r?\n/)
        .find((line) => line.startsWith('data: '))
        ?.slice(6);
      if (!data) continue;
      const event = JSON.parse(data);
      if (event.type === 'error' || event.type === 'run.failed') {
        throw new Error(`AI BFF smoke run failed: ${event.category ?? 'unknown'}`);
      }
      if (event.type === 'final') {
        if (typeof event.text !== 'string' || !event.text.trim()) {
          throw new Error('AI BFF returned an empty answer');
        }
        finalSeen = true;
      }
    }
  }
  await reader.cancel();
  if (!finalSeen) throw new Error('AI BFF stream ended without final event');
} finally {
  clearTimeout(streamTimer);
}

console.log('AI BFF round-trip smoke: PASS');
