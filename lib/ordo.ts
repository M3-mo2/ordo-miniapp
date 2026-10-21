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
  body: unknown;
  session?: string;
  signal?: AbortSignal;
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
  if (session) headers.set("Authorization", `Bearer ${session}`);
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

/**
 * Calls the Ordo API and parses the JSON response.
 *
 * `path` is appended to `ORDO_API_URL` (a leading slash is expected, e.g.
 * `/api/me`). Throws `OrdoError` on a non-2xx response, and a plain `Error`
 * naming the missing variable when the server environment is not configured.
 */
export async function ordoFetch<T = unknown>(
  path: string,
  options: OrdoFetchOptions = {},
): Promise<T> {
  const { baseUrl, apiKey } = requireEnv();
  const { method, body, session, init } = options;

  const headers = buildHeaders(apiKey, session, init?.headers);
  if (body !== undefined) headers.set("Content-Type", "application/json");

  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    method: method ?? init?.method ?? "GET",
    headers,
    body: body !== undefined ? JSON.stringify(body) : init?.body,
  });

  if (!response.ok) throw await errorFromResponse(response);

  // 204/empty bodies (e.g. a route that only signals success) parse to undefined.
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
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
  headers.set("Content-Type", "application/json");
  // SSE must not be buffered by an intermediary.
  headers.set("Accept", "text/event-stream");

  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(options.body),
    signal: options.signal,
  });

  if (!response.ok) throw await errorFromResponse(response);
  if (!response.body) {
    throw new Error("Ordo streaming response had no body to pipe through.");
  }
  return response.body;
}
