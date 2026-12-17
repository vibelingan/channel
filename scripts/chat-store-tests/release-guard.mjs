// One visitor, one fresh conversation, one question. Never retry a write
// after an ambiguous failure, even if the page starts a new conversation.
export function createChatGuard(service, legacy, question) {
  const base = legacy ? '/api/ai/conversations' : '/api/ai/v2/conversations';
  let created = false;
  let sentTo;
  return (verb, url, createdId, postBody) => {
    if (url.origin !== service) return 'wrongApiOrigin';
    if (verb === 'OPTIONS') return;
    const path = url.pathname;
    if (verb === 'GET') {
      if (sentTo && path === `${sentTo}/events`) return;
      return 'blockedUnexpectedRead';
    }
    if (verb !== 'POST') return 'blockedUnexpectedAction';
    if (!postBody) return 'writeBeforeSubmit';
    if (url.search) return 'blockedUnexpectedPost';
    if (path === base) {
      if (created) return 'blockedDuplicatePost';
      created = true;
      return;
    }
    if (
      !created ||
      path !== `${base}/${createdId}/messages` ||
      !/^\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/messages$/.test(path.slice(base.length))
    )
      return 'blockedUnexpectedPost';
    if (sentTo) return 'blockedDuplicatePost';
    if (!question || postBody.message !== question || postBody.catalogAction)
      return 'unexpectedQuestion';
    sentTo = path.slice(0, -'/messages'.length);
  };
}

export function matchesFinal(visible, final) {
  const normalize = (text) => text?.replaceAll(/\s+/g, ' ').trim();
  return Boolean(normalize(final)) && normalize(visible) === normalize(final);
}

// Playwright can synthesize preflight responses when routing is enabled.
// Probe the actual API directly before allowing the website to write anything.
export async function checkCors(client, site, service, legacy) {
  if (site === service) return;
  const base = legacy ? '/api/ai/conversations' : '/api/ai/v2/conversations';
  const id = '00000000-0000-4000-8000-000000000001';
  for (const [suffix, verb, required] of [
    ['', 'POST', ['content-type']],
    [`/${id}/messages`, 'POST', ['authorization', 'content-type']],
    [`/${id}/events`, 'GET', ['authorization', 'last-event-id']],
  ]) {
    const r = await client.fetch(service + base + suffix, {
      method: 'OPTIONS',
      maxRedirects: 0,
      timeout: 10000,
      headers: {
        Origin: site,
        'Access-Control-Request-Method': verb,
        'Access-Control-Request-Headers': required.join(', '),
      },
    });
    const h = r.headers();
    const allowed = (name) => (h[name] ?? '').split(',').map((v) => v.trim().toLowerCase());
    if (
      !r.ok() ||
      h['access-control-allow-origin'] !== site ||
      !allowed('access-control-allow-methods').includes(verb.toLowerCase()) ||
      !required.every((key) => allowed('access-control-allow-headers').includes(key))
    ) {
      throw new Error(`Preflight failed before any writes: ${verb} ${base}${suffix}`);
    }
  }
}
