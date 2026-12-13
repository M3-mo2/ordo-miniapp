# UI skins

Two chat UIs render the same data over the same backend: the current one
(`default`) and the beUI-based one (`beui`, added in Task 2). A skin is selected
by configuration; it is not a fork of the app.

## How a skin is selected

`lib/skins.ts` is pure (no React, no `next/*`). `resolveSkin` reads, in order:

1. **Explicit query** — `?skin=beui`, honoured **only** when
   `NEXT_PUBLIC_SKIN_PREVIEW === "1"`. Production is not switchable by URL.
2. **Cookie** — `ordo_skin`, set by the preview route below. Wins over the
   build env, which is how QA flips one browser without a redeploy.
3. **Build env** — `NEXT_PUBLIC_UI_SKIN`.
4. **Default** — `default`.

An unknown name at any level falls through to the next source and finally to
`default`; it never throws. `beui` is a valid name even before its module
exists, because resolving a name is separate from having a skin.

The root layout (a server component) reads the httpOnly cookie and the build env
once per request and provides the resolved name through `SkinProvider`. The
single place that used to render `ChatThread` (`app/page.tsx`) now renders
`<SkinThread …/>` with the same props object; the slot looks up
`SKINS[skin].Thread`.

`components/skins/registry.tsx` maps:

- `default` → `components/chat-thread.tsx` `ChatThread` (unchanged, imported
  directly so its component identity is preserved),
- `beui` → a `next/dynamic(..., { ssr: false })` loadable. Until Task 2 this
  resolves to `components/skins/beui/thread.tsx`, a placeholder that renders
  the default thread under `data-testid="beui-skin-placeholder"`.

The dynamic import is why the default path's first-load budget does not pay for
a non-default skin. Verify with:

```bash
npm run build
node scripts/measure-first-load.mjs
```

## Flipping production

Set `NEXT_PUBLIC_UI_SKIN=beui` and **redeploy**. `NEXT_PUBLIC_*` values are
inlined at build time; changing the variable on a running container does not
change the UI. To revert, set it back to `default` (or unset it) and redeploy.

## QA preview

Enable the preview switch in the build (`NEXT_PUBLIC_SKIN_PREVIEW=1`), then
either visit `/?skin=beui` for a one-off preview (the proxy forwards the query
to the root layout only in a preview build), or use the persistent cookie:

```
GET /api/skin?name=beui&next=/
```

The route is **404 unless** `NEXT_PUBLIC_SKIN_PREVIEW === "1"`. When enabled it
sets `ordo_skin=beui` (`httpOnly`, `sameSite=lax`, 30 days, `path=/`) and
redirects to `next`. `next` must be a same-origin relative path; `//evil`,
`https://evil` and `\evil` all fall back to `/`. To return to the default UI,
visit `/api/skin?name=default&next=/` (or clear the cookie).

## Contract a skin must satisfy

A skin changes presentation only. It must:

- accept exactly today's `ChatThread` props: `messages`, `thinking`, `liveTools`,
  `conversationId`, `streaming`, `reconnecting`, `stillWorkingOnServer`,
  `reopened`, `className`.
- render the same semantics with these `data-testid` hooks preserved:
  `chat-thread`, `message-prose`, `tool-file-card` (with its `data-action`,
  `data-state`, `data-error-code` attributes), `tool-file-lines`,
  `tool-file-queued`, `tool-file-error`, `tool-file-error-details`,
  `open-in-telegram`, `chat-shell`.
- **never** call the network itself: no new `fetch`, no second POST, no new
  turn. The shell owns sending and stopping, and passes `onSend` / `onStop`
  down; a skin renders what it is given.
- leave auth, cookies and the session untouched.

## Adding a skin

1. Add the name to `SKIN_NAMES` in `lib/skins.ts` (this makes it resolvable).
2. Add a module under `components/skins/<name>/` that default-exports a
   component accepting `SkinThreadProps` (`ComponentProps<typeof ChatThread>`).
3. Register it in `SKINS` behind `next/dynamic(..., { ssr: false })` so the
   default path keeps its first-load budget.
4. Keep the tests in `lib/__tests__/skins.test.ts` green — in particular the
   identity assertion that `SKINS.default.Thread === ChatThread`.

Task 2 adds `components/skins/beui/` for real: the same props as `ChatThread`,
the `data-testid` hooks above, no network calls, and it removes the
`beui-skin-placeholder` marker from the current placeholder module.
