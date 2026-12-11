/**
 * Cloudflare Worker in front of the Ordo Mini App.
 *
 * Purpose: the URL users see in Telegram is `<name>.<account>.workers.dev`,
 * never the Zerops-assigned hostname. Nothing else — no auth, no rewriting, no
 * caching decisions beyond passing the origin's headers through.
 *
 * Two things must stay exactly as they are, or the app breaks in ways that look
 * like random bugs:
 *
 * 1. The response body is passed through as a stream (`upstream.body`). Reading
 *    it into a buffer would break `/api/chat/stream` (SSE): every token would
 *    arrive only after the whole answer finished.
 * 2. `content-encoding` / `content-length` are deleted. Cloudflare's fetch
 *    already decodes the origin's gzip/brotli, so forwarding those headers makes
 *    the browser try to decode decoded bytes.
 */

const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
];

export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);
    const origin = new URL(env.ORIGIN_URL);

    const target = new URL(origin.origin);
    target.pathname = incoming.pathname;
    target.search = incoming.search;

    const headers = new Headers(request.headers);
    headers.set("host", origin.host);
    // Nothing from a previous hop should be trusted downstream.
    for (const name of HOP_BY_HOP) headers.delete(name);

    const hasBody = !["GET", "HEAD"].includes(request.method);

    const upstream = await fetch(target.toString(), {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      // Never follow a redirect to the origin hostname: that would put the
      // Zerops URL back in front of the user (and in the address bar).
      redirect: "manual",
    });

    const responseHeaders = new Headers(upstream.headers);
    for (const name of HOP_BY_HOP) responseHeaders.delete(name);

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  },
};
