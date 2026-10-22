// Rotate the Cloudflare CNAME that fronts the Mini App.
//
//   node scripts/rotate-domain.mjs <new-railway-host>
//
// When the Railway account (and therefore the `*.up.railway.app` host) is
// rotated, the user-facing URL `chat.<owned-domain>` must stay fixed. This
// script repoints the single Cloudflare CNAME at the new host and prints the
// before/after values. It is idempotent: re-running with the same host makes
// no observable change.
//
// Reads (from the environment, never from disk):
//   CF_API_TOKEN    — scoped Cloudflare API token (DNS edit, single zone)
//   CF_ZONE_ID      — the zone's id
//   CF_RECORD_NAME  — the record name to update, e.g. `chat`
//
// This is a plain Node ESM script: it must not import the app, Next.js, or
// TypeScript, and it must be runnable from outside the app tree.

import process from "node:process";
import { pathToFileURL } from "node:url";

const API_BASE = "https://api.cloudflare.com/client/v4";
const REQUIRED_ENV = ["CF_API_TOKEN", "CF_ZONE_ID", "CF_RECORD_NAME"];

const USAGE = "usage: node scripts/rotate-domain.mjs <new-railway-host>";

// --- pure helpers (exported for tests) ------------------------------------

/**
 * Parse the CLI argv.
 * @param {string[]} argv full argv (e.g. `process.argv`)
 * @returns {{host: string, error: null} | {host: null, error: string}}
 */
export function parseArgs(argv) {
  const host = argv[2];
  if (!host || host.startsWith("-")) {
    return { host: null, error: USAGE };
  }
  return { host, error: null };
}

/**
 * Build the DNS-record PUT payload, preserving `type`, `proxied` and `ttl`
 * and only repointing `content` at the new target.
 * @param {{type: string, name: string, content: string, proxied?: boolean, ttl?: number}} current
 * @param {string} target
 * @returns {{type: string, name: string, content: string, proxied: boolean, ttl: number|undefined}}
 */
export function buildRecordUpdate(current, target) {
  return {
    type: current.type,
    name: current.name,
    content: target,
    proxied: current.proxied ?? true,
    ttl: current.ttl,
  };
}

/**
 * Return the required config from `env`, or throw an actionable error naming
 * every missing variable.
 * @param {Record<string, string|undefined>} env
 * @returns {{CF_API_TOKEN: string, CF_ZONE_ID: string, CF_RECORD_NAME: string}}
 */
export function requireEnv(env) {
  const missing = REQUIRED_ENV.filter((key) => !env[key] || !env[key].trim());
  if (missing.length > 0) {
    throw new Error(
      `Missing required env var(s): ${missing.join(", ")}. ` +
        "Set them (see README \u201cDeploy & rotate\u201d) before rotating.",
    );
  }
  return {
    CF_API_TOKEN: env.CF_API_TOKEN,
    CF_ZONE_ID: env.CF_ZONE_ID,
    CF_RECORD_NAME: env.CF_RECORD_NAME,
  };
}

/**
 * Does `recordName` refer to `name`, allowing either form?
 * Cloudflare's API returns a record's `name` as an FQDN (e.g.
 * `chat.example.com`) while operators usually think in short labels
 * (`chat`), so accept both: an exact FQDN match, or a label match against
 * the FQDN's first component(s).
 * @param {string} recordName
 * @param {string} name
 * @returns {boolean}
 */
function namesMatch(recordName, name) {
  return (
    recordName === name ||
    recordName.startsWith(`${name}.`) ||
    name.startsWith(`${recordName}.`)
  );
}

/**
 * Find the CNAME record named `name` (short label or FQDN) in a DNS-records
 * list. Non-CNAME records (e.g. a `TXT` verification record on the same name)
 * are ignored.
 * @param {Array<{name: string, type: string}>} records
 * @param {string} name
 * @returns {object|undefined}
 */
export function findRecord(records, name) {
  return records.find(
    (record) => record.type === "CNAME" && namesMatch(record.name, name),
  );
}

// --- network path (thin) ---------------------------------------------------

async function cfFetch(path, { token, method = "GET", body } = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || payload.success === false) {
    const detail =
      payload?.errors?.map((e) => `${e.code}: ${e.message}`).join("; ") ??
      `HTTP ${response.status}`;
    throw new Error(`Cloudflare API request failed (${method} ${path}): ${detail}`);
  }
  return payload.result;
}

async function main() {
  const { host, error } = parseArgs(process.argv);
  if (error) {
    console.error(error);
    process.exit(2);
  }

  let config;
  try {
    config = requireEnv(process.env);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }

  const { CF_API_TOKEN, CF_ZONE_ID, CF_RECORD_NAME } = config;
  // Fetch the zone's CNAMEs and match client-side. The server `?name=` filter
  // is exact-FQDN, so a short label (`chat`) would match nothing; matching
  // here lets both `chat` and `chat.example.com` work.
  const records = await cfFetch(
    `/zones/${CF_ZONE_ID}/dns_records?type=CNAME`,
    { token: CF_API_TOKEN },
  );

  const current = findRecord(records, CF_RECORD_NAME);
  if (!current) {
    console.error(
      `Error: no DNS record named "${CF_RECORD_NAME}" in zone ${CF_ZONE_ID}. ` +
        "Create the CNAME first (see README \u201cDeploy & rotate\u201d \u2192 initial domain setup).",
    );
    process.exit(1);
  }

  console.log(`Before: ${current.name} ${current.type} -> ${current.content}` +
    (current.proxied ? " (proxied)" : ""));

  if (current.content === host) {
    console.log(`After:  ${current.name} ${current.type} -> ${host} (unchanged)`);
    return;
  }

  const updated = await cfFetch(
    `/zones/${CF_ZONE_ID}/dns_records/${current.id}`,
    { token: CF_API_TOKEN, method: "PUT", body: buildRecordUpdate(current, host) },
  );

  console.log(`After:  ${updated.name} ${updated.type} -> ${updated.content}` +
    (updated.proxied ? " (proxied)" : ""));
}

// Only run when invoked directly, so tests can import the helpers safely.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
