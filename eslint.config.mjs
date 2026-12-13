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

// The modules that hold the pipeline's steps, in both forms a file can use:
// the alias (`@/lib/session`) and a relative path (`../../../lib/session`).
// `no-restricted-imports` matches the source string exactly, so a relative
// path walked past both fences until this regex existed — proven with probes
// in `app/api/` and `lib/`, not assumed. Escaped `/` inside the selector regex
// is the form the alias selector below already uses.
const PIPELINE_STEP_MODULES = String.raw`(^@\/lib\/|(^|\/)lib\/)(route-helpers|session|cid)$`;
const PIPELINE_STEP_NAMES =
  /^(badSession|readFormDataCapped|readJsonCapped|rejectCrossSite|rejectNonJsonBody|rejectNonMultipartBody|rejectOversizedBody|readSession|encodeCid)$/;

// Boundary 2 needs a looser match than boundary 1: a component reaches a
// server module either by alias or by any relative path (`../../lib/session`,
// `./ordo` from inside `lib/`), and `no-restricted-imports` compares the source
// string exactly. This matches on the module name at a path boundary, which is
// what every spelling has in common.
const SERVER_MODULE_PATHS = String.raw`(^|\/)(ordo|session|route-pipeline|route-helpers)$`;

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
    // Third-party beUI registry sources are vendored verbatim (MIT, see
    // components/skins/beui/vendor/LICENSE). Their upstream hooks predate this
    // repo's React Compiler lint rules; the skin's own file is linted normally.
    "components/skins/beui/vendor/**",
  ]),
  {
    // Boundary 1 — the order is not re-implemented in a handler.
    files: ["app/api/**/route.{ts,tsx,js,jsx}"],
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
          // The dynamic form, alias or relative: `await import(...)`.
          selector: `ImportExpression[source.value=/${PIPELINE_STEP_MODULES}/]`,
          message: PIPELINE_STEPS_MESSAGE,
        },
        {
          // The static form by a relative path: `import { x } from
          // "../../lib/session"`. Named steps only, so a route may still
          // import `NO_STORE` or a cap constant from the same file. The alias
          // form is already refused by `no-restricted-imports` below, so this
          // selector starts at `.` and does not report the same line twice.
          // The dot is a character class, not `\.`: an escaped dot did not
          // survive to the regex — `eslint --print-config` showed `/^./`,
          // which matches every specifier and so reported the alias case
          // twice (proven with probes: 2 messages before, 1 after).
          selector: `ImportDeclaration[source.value=/^[.]/][source.value=/${PIPELINE_STEP_MODULES}/] > ImportSpecifier[imported.name=${PIPELINE_STEP_NAMES}]`,
          message: PIPELINE_STEPS_MESSAGE,
        },
        {
          // `import * as helpers from "../../lib/route-helpers"` hands over
          // every step at once, so the module itself is refused.
          selector: `ImportDeclaration[source.value=/^[.]/][source.value=/${PIPELINE_STEP_MODULES}/] > ImportNamespaceSpecifier`,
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
    // linted clean while the same import in `components/` failed.
    //
    // The two pipeline modules are exempt (`route-pipeline.ts` composes the
    // readers in `route-helpers.ts`) and so are the tests, which import them on
    // purpose. The other server modules stay in scope: nothing server-only
    // needs to import them today, so keeping them fenced costs nothing and
    // closes the path where a client file reaches a secret through a re-export.
    //
    // Read once, by the syntax selector below: it matches the module name at a
    // path boundary, so the alias and the relative path are the same case. It
    // replaces a `no-restricted-imports` pattern list that compared the source
    // string exactly and therefore let `../../lib/session` through.
    files: [
      "components/**/*.{ts,tsx}",
      "hooks/**/*.{ts,tsx}",
      "app/**/*.tsx",
      "lib/**/*.{ts,tsx}",
    ],
    ignores: ["lib/route-helpers.ts", "lib/route-pipeline.ts", "lib/__tests__/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: `ImportDeclaration[source.value=/${SERVER_MODULE_PATHS}/]`,
          message: SERVER_ONLY_MESSAGE,
        },
        {
          selector: `ImportExpression[source.value=/${SERVER_MODULE_PATHS}/]`,
          message: SERVER_ONLY_MESSAGE,
        },
      ],
    },
  },
]);

export default eslintConfig;
