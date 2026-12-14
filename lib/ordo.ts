// Server-side Ordo API client.
//
// This module talks to the Ordo HTTP API (docs/miniapp-api.md) server-to-server.
// It attaches the service key (`X-Api-Key: ORDO_API_KEY`) to every call and the
// session bearer (`Authorization: Bearer <session>`) to user-scoped calls. The
// service key is a secret and must never reach the browser: only Next.js route
// handlers import this file, never a client component (AGENTS.md, Ruling F5).
//
// It is deliberately framework-free — no `next/*` imports — so it is directly
// unit-testable. Route handlers (Tasks 4-5) are the layers that touch
// `next/headers` and cookies.
//
// Environment is read at *call* time, not at import time, so importing this
// module never throws (a route module can be loaded without secrets present).

import { API_ERROR_CODES, OrdoError, type ApiErrorCode } from "@/lib/types";
import { isHeaderSafeSessionToken } from "@/lib/session-token";

export type OrdoFetchOptions = {
  method?: string;
  /** JSON-serialized as the request body when present. */
  body?: unknown;
  /** Ordo session token; adds `Authorization: Bearer <session>`. */
  session?: string;
  /** Extra `RequestInit` fields (e.g. `signal`, `cache`). */
  init?: RequestInit;
};

export type OrdoStreamOptions = {
  body?: unknown;
  session?: string;
  signal?: AbortSignal;
  /** Ordo method; defaults to `"POST"` (the send path). */
  method?: "GET" | "POST";
};

const API_ERROR_CODES_SET: ReadonlySet<string> = new Set(API_ERROR_CODES);

function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === "string" && API_ERROR_CODES_SET.has(value);
}

/** Reads `ORDO_API_URL`/`ORDO_API_KEY`, or throws naming the missing variable. */
function requireEnv(): { baseUrl: string; apiKey: string } {
  const baseUrl = process.env.ORDO_API_URL;
  if (!baseUrl) {
    throw new Error(
      "ORDO_API_URL is not set. Set it to the Ordo API base URL in the server environment.",
    );
  }
  const apiKey = process.env.ORDO_API_KEY;
  if (!apiKey) {
    throw new Error(
      "ORDO_API_KEY is not set. Set it to the Ordo service key in the server environment.",
    );
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey };
}

function buildHeaders(apiKey: string, session: string | undefined, base?: HeadersInit): Headers {
  const headers = new Headers(base);
  headers.set("X-Api-Key", apiKey);
  if (session !== undefined) {
    // A cookie value is attacker-chosen bytes. NUL/CR/LF make `fetch` throw
    // (`TypeError: invalid header value`), which used to surface as `502` plus
    // a stack log for what is a bad session (finding 6). Refuse it here, before
    // the header exists, as the 401 it is — one line, no stack, no value.
    if (!isHeaderSafeSessionToken(session)) {
      console.warn(
        "Ordo client: refused a malformed session token before building the Authorization header",
      );
      throw new OrdoError("invalid_session", 401);
    }
    headers.set("Authorization", `Bearer ${session}`);
  }
  return headers;
}

/**
 * Builds an `OrdoError` from a non-2xx response. The body is the `{ code }`
 * envelope (docs/miniapp-api.md §3); `not_subscribed` additionally carries
 * `channels`, which is preserved verbatim in `payload`. An unparseable or
 * unrecognized body maps to the generic `error` code.
 */
async function errorFromResponse(res: Response): Promise<OrdoError> {
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    payload = undefined;
  }
  const rawCode = (payload as { code?: unknown } | undefined)?.code;
  const code: ApiErrorCode = isApiErrorCode(rawCode) ? rawCode : "error";
  return new OrdoError(code, res.status, payload);
}

/** Default deadline for a non-streaming Ordo call: a few seconds. */
export const ORDO_JSON_TIMEOUT_FALLBACK_MS = 5_000;

/**
 * The configured deadline for a non-streaming Ordo call.
 *
 * `ordoStream` already carries the client's abort plus a 10-minute stream
 * deadline. Every JSON proxy would otherwise wait forever if Ordo stalled,
 * holding a socket and a concurrency slot. Read at call time, like the rest of
 * the environment here.
 */
export function ordoJsonTimeoutMs(): number {
  const raw = process.env.ORDO_JSON_TIMEOUT_MS;
  if (raw === undefined) return ORDO_JSON_TIMEOUT_FALLBACK_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : ORDO_JSON_TIMEOUT_FALLBACK_MS;
}

/**
 * Calls the Ordo API and parses the JSON response.
 *
 * `path` is appended to `ORDO_API_URL` (a leading slash is expected, e.g.
 * `/api/me`). Throws `OrdoError` on a non-2xx response, and a plain `Error`
 * naming the missing variable when the server environment is not configured.
 *
 * The whole call (headers, body and response parse) is bounded by
 * `ORDO_JSON_TIMEOUT_MS`; an abort becomes `OrdoError("error", 504)` so the
 * route's existing envelope mapping answers `504 {"code":"error"}` without
 * leaking an internal error. A caller-supplied `init.signal` is combined with
 * that deadline.
 */
export async function ordoFetch<T = unknown>(
  path: string,
  options: OrdoFetchOptions = {},
): Promise<T> {
  const { baseUrl, apiKey } = requireEnv();
  const { method, body, session, init } = options;

  const headers = buildHeaders(apiKey, session, init?.headers);
  if (body !== undefined) headers.set("Content-Type", "application/json");

  const controller = new AbortController();
  const callerSignal = init?.signal ?? undefined;
  const onCallerAbort = () => controller.abort();
  if (callerSignal !== undefined) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timer = setTimeout(() => controller.abort(), ordoJsonTimeoutMs());
  // `unref` is Node-only; a pending deadline must not hold the process open.
  const unrefable = timer as unknown as { unref?: () => void };
  if (typeof unrefable.unref === "function") unrefable.unref();

  try {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      method: method ?? init?.method ?? "GET",
      headers,
      body: body !== undefined ? JSON.stringify(body) : init?.body,
      signal: controller.signal,
    });

    if (!response.ok) throw await errorFromResponse(response);

    // 204/empty bodies (e.g. a route that only signals success) parse to undefined.
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  } catch (error) {
    if (controller.signal.aborted) throw new OrdoError("error", 504);
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

/**
 * Starts the SSE turn and returns Ordo's raw response body for pipe-through.
 *
 * The body is intentionally **not** parsed here: the route handler streams it
 * to the browser, and the client-side parser (Task 11) owns frame decoding.
 * A non-2xx response (checked before the stream starts) throws `OrdoError`
 * built from the `{ code }` envelope.
 */
export async function ordoStream(
  path: string,
  options: OrdoStreamOptions,
): Promise<ReadableStream<Uint8Array>> {
  const { baseUrl, apiKey } = requireEnv();

  const headers = buildHeaders(apiKey, options.session);
  const method = options.method ?? "POST";
  if (method === "POST") headers.set("Content-Type", "application/json");
  // SSE must not be buffered by an intermediary.
  headers.set("Accept", "text/event-stream");

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: method === "POST" ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });

  if (!response.ok) throw await errorFromResponse(response);
  if (!response.body) {
    throw new Error("Ordo streaming response had no body to pipe through.");
  }
  return response.body;
}
