import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// Two boundaries that used to be prose in three files and one in AGENTS.md.
//
// The rule of thumb: a rule that lives only in a comment is a rule that the
// next handler breaks by accident. Both of these fail the build instead.
//
//   1. `app/api/**/route.ts` may not import the pipeline's steps by name. The
//      order (guard → session → id → media type → capped body) exists once, in
//      `lib/route-pipeline.ts`; a route that re-assembles it by hand is how
//      both of QA's High findings on the SSE route happened. A handler chooses
//      *what* it needs (`withRoute({ cid: true, body: { kind: "json" } }, …)`)
//      and the pipeline decides the order.
//
//   2. A component or hook is client code and must never reach a server-only
//      module: `lib/ordo.ts` holds the Ordo service key, `lib/session.ts` reads
//      the httpOnly token, `lib/route-pipeline.ts` and `lib/route-helpers.ts`
//      exist to serve route handlers. The key must never be in a client bundle,
//      so the import is refused rather than trusted to review.

const PIPELINE_STEPS_MESSAGE =
  "Route handlers do not run the request pipeline by hand: use withRoute / " +
  "withPublicRoute from @/lib/route-pipeline (see the order documented there).";

const SERVER_ONLY_MESSAGE =
  "This module is server-only (service key, session cookie or route pipeline). " +
  "Client code reaches the server through the /api routes, never by import.";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
  {
    // Boundary 1 — the order is not re-implemented in a handler.
    files: ["app/api/**/route.ts"],
    // The CSP report sink is the one route outside the pipeline on purpose: it
    // reads raw bytes with its own 2 KB budget and answers 204 to everything
    // (docs/security notes, N11/N13), so it has no session and no `cid` to run
    // through. Its own test suite is what pins it.
    ignores: ["app/api/csp-report/route.ts"],
    rules: {
      // `no-restricted-imports` only sees static `import` declarations, so
      // `await import("@/lib/route-helpers")` walked straight past it. This is
      // the same fence on the dynamic form: a route that wants a step must name
      // the module at the top of the file, where the review can see it.
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "ImportExpression[source.value=/^@\\/lib\\/(route-helpers|session|cid)$/]",
          message: PIPELINE_STEPS_MESSAGE,
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@/lib/cid",
              importNames: ["encodeCid"],
              message: PIPELINE_STEPS_MESSAGE,
            },
            {
              name: "@/lib/session",
              importNames: ["readSession"],
              message: PIPELINE_STEPS_MESSAGE,
            },
            {
              name: "@/lib/route-helpers",
              // Steps in the order, not every refusal: a handler may still
              // answer 413/415 itself for a size only it can see (the parsed
              // form in `uploads`, the `initData` string in `session`).
              importNames: [
                "badSession",
                "readFormDataCapped",
                "readJsonCapped",
                "rejectCrossSite",
                "rejectNonJsonBody",
                "rejectNonMultipartBody",
                "rejectOversizedBody",
              ],
              message: PIPELINE_STEPS_MESSAGE,
            },
          ],
        },
      ],
    },
  },
  {
    // Boundary 2 — client code cannot reach a server-only module.
    //
    // `lib/**` is in the list because that is where a helper shared by a route
    // and a component gets written: a probe file there importing `@/lib/ordo`
    // linted clean while the same import in `components/` failed. The server
    // modules themselves are exempt — they are the ones allowed to know each
    // other — and so are the tests, which import them on purpose.
    files: [
      "components/**/*.{ts,tsx}",
      "hooks/**/*.{ts,tsx}",
      "app/**/*.tsx",
      "lib/**/*.{ts,tsx}",
    ],
    ignores: ["lib/route-helpers.ts", "lib/route-pipeline.ts", "lib/__tests__/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@/lib/ordo", "@/lib/session", "@/lib/route-pipeline", "@/lib/route-helpers", "**/lib/ordo"],
              message: SERVER_ONLY_MESSAGE,
            },
          ],
        },
      ],
    },
  },
]);

export default eslintConfig;
