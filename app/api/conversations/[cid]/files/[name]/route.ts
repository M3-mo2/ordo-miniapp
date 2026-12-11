import { NextResponse, type NextRequest } from "next/server";
import {
  API_ERROR_CODES,
  OrdoError,
  type ApiErrorCode,
} from "@/lib/types";
import { errorBody, NO_STORE } from "@/lib/route-helpers";
import { withRoute, type RouteArgs } from "@/lib/route-pipeline";

const FILE_NAMES = new WeakMap<NextRequest, string>();

function notFound(): NextResponse {
  return NextResponse.json({ code: "not_found" }, { status: 404, headers: NO_STORE });
}

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isSafeFileName(raw: string | undefined): raw is string {
  if (typeof raw !== "string" || raw.length === 0) return false;
  if (raw === "." || raw.includes("..")) return false;
  if (raw.includes("/") || raw.includes("\\")) return false;
  for (const character of raw) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0 || code === 0x7f || code < 0x20) return false;
  }
  return decodeOnce(raw) === raw;
}

function fileNameFromPath(pathname: string): string | undefined {
  const marker = "/files/";
  const index = pathname.lastIndexOf(marker);
  if (index === -1) return undefined;
  const segment = pathname.slice(index + marker.length);
  if (segment.length === 0 || segment.includes("/")) return undefined;
  return decodeOnce(segment);
}

function contentDisposition(name: string): string {
  const cleaned = name.replace(/["\\\r\n]/g, "_");
  if (/^[\x20-\x7e]*$/.test(cleaned)) {
    return `attachment; filename="${cleaned}"`;
  }
  const ascii = cleaned.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return (
    typeof value === "string" &&
    (API_ERROR_CODES as readonly string[]).includes(value)
  );
}

async function upstreamError(upstream: Response): Promise<NextResponse> {
  if (upstream.status === 401) {
    return NextResponse.json(
      { code: "bad_session" },
      { status: 401, headers: NO_STORE },
    );
  }
  if (upstream.status === 404) return notFound();

  let payload: unknown;
  try {
    payload = await upstream.json();
  } catch {
    payload = undefined;
  }
  const rawCode = (payload as { code?: unknown } | undefined)?.code;
  const code: ApiErrorCode = isApiErrorCode(rawCode) ? rawCode : "error";
  return NextResponse.json(errorBody(new OrdoError(code, upstream.status, payload)), {
    status: upstream.status,
    headers: NO_STORE,
  });
}

const handle = withRoute({ cid: true }, async ({ req, session, cid }) => {
  const name =
    FILE_NAMES.get(req) ?? fileNameFromPath(req.nextUrl.pathname);
  if (!isSafeFileName(name)) return notFound();

  const baseUrl = process.env.ORDO_API_URL;
  const apiKey = process.env.ORDO_API_KEY;
  if (!baseUrl || !apiKey) {
    console.error(
      `GET /api/conversations/${cid}/files/${name}: Ordo environment is not configured`,
    );
    return NextResponse.json(
      { code: "error" },
      { status: 502, headers: NO_STORE },
    );
  }

  let upstream: Response;
  try {
    upstream = await fetch(
      `${baseUrl.replace(/\/+$/, "")}/api/conversations/${cid}/files/${encodeURIComponent(name)}`,
      {
        method: "GET",
        headers: {
          "X-Api-Key": apiKey,
          Authorization: `Bearer ${session}`,
        },
        cache: "no-store",
        signal: req.signal,
      },
    );
  } catch (error) {
    console.error(
      `GET /api/conversations/${cid}/files/${name}: Ordo proxy call failed`,
      error,
    );
    return NextResponse.json(
      { code: "error" },
      { status: 502, headers: NO_STORE },
    );
  }

  if (!upstream.ok) return upstreamError(upstream);

  const headers = new Headers();
  const contentType = upstream.headers.get("content-type");
  if (contentType !== null) headers.set("content-type", contentType);
  const contentLength = upstream.headers.get("content-length");
  if (contentLength !== null) headers.set("content-length", contentLength);
  headers.set("content-disposition", contentDisposition(name));
  headers.set("cache-control", "no-store");

  return new Response(upstream.body, { status: 200, headers });
});

export function GET(
  req: NextRequest,
  args?: RouteArgs,
): Promise<Response> {
  if (args !== undefined) {
    return (async () => {
      const params = await args.params;
      if (typeof params.name === "string") FILE_NAMES.set(req, params.name);
      return handle(req, args);
    })();
  }
  return handle(req, args);
}
