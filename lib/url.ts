/**
 * Returns an absolute http(s) URL, or `undefined`.
 *
 * React 19 does not filter href/src schemes: a backend value like
 * `javascript:...` reaches the DOM intact. Every href we render ourselves
 * goes through this. Absolute only — protocol-relative `//host` and relative
 * paths are rejected, because both call sites expect a full URL.
 */
export function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim();
  if (raw.length === 0) return undefined;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username || url.password) return undefined; // https://ordo.t.me@evil
  return url.toString();
}
