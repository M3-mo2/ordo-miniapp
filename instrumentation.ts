// Runs once when a Next.js server starts (not during `next build`). The one
// check here is D12: a production server must not accept traffic with a CSP that
// has no inline-script hashes, because that build is a blank page.
//
// `npm run build` runs the npm `postbuild` lifecycle hook, which executes
// `scripts/apply-csp-hashes.mjs`. A bare `next build` does not. The check reads
// the routes manifest and throws before the server reports ready, so the unsafe
// path cannot silently ship.

export async function register(): Promise<void> {
  // Only the Node server start is checked; the Edge module must never evaluate
  // the `node:fs` import, so the guard is loaded dynamically after this test.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { assertProductionCspHashes } = await import("./lib/csp-build-guard");
  assertProductionCspHashes();
}
