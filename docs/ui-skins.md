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
- `beui` → a `next/dynamic(..., { ssr: false })` loadable resolving to
  `components/skins/beui/thread.tsx`, the real beUI-based skin (see the
  vendored inventory below). The Task 1 placeholder marker is gone.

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

Task 2 added `components/skins/beui/` for real: the same props as `ChatThread`,
the `data-testid` hooks above, no network calls, and it removed the
`beui-skin-placeholder` marker.

## beui skin — vendored inventory

The vendored sources live under `components/skins/beui/vendor/` and keep the
upstream MIT notice (`vendor/LICENSE`). Import paths were rewritten to that
tree; `vendor/lib/utils.ts` re-exports this app's existing `cn` drop-in (the
`cn` package is clsx + tailwind-merge), so `clsx` and `tailwind-merge` are not
installed separately. The registry bundles share a helper graph, so the union
of all eight slugs is vendored once (67 files).

Installed slugs → primary files:

| slug | vendored component |
| --- | --- |
| `message-bubble` | `components/agents/message-bubble.tsx` |
| `message-scroller` | `components/agents/message-scroller.tsx` |
| `prompt-input` | `components/agents/prompt-input.tsx` |
| `streaming-response` | `components/agents/streaming-response.tsx` |
| `tool-result` | `components/agents/tool-result.tsx` |
| `file-diff` | `components/agents/file-diff.tsx` |
| `agent-activity` | `components/agents/agent-activity/{index,activity-row,messages,types}` |
| `todo-list` | `components/agents/todo-list.tsx` |

Shared helpers vendored once (the rest of the 67-file union):

- `components/agents/`: `agent-code`, `agent-disclosure`, `citations`,
  `clip-resize-frame`, `icon-swap`, `loading-states/*`, `message-context`.
- `components/motion/`: `action-swap`, `action-swap-roll`, `button/*`,
  `dropdown-menu*`, `magnetic`, `menu/*`, `popover-position`, `preview-rail`,
  `text-shimmer`, `tooltip*`.
- `lib/`: `audio-context`, `ease`, `favicon`, `hooks/*`, `i18n`, `layers`,
  `merge-refs`, `presence-gate`, `sound`, `sounds/*`, `text-shimmer`, `touch`,
  `utils` (re-exported `cn`).

Dependencies added for the vendored files (all recorded in `package.json`):

- `motion` — every beUI animation/primitive imports `motion/react`.
- `@floating-ui/dom` — the vendored tooltip/positioner graph.
- `shiki` — the vendored `agent-code` highlighter for `file-diff`/`tool-result`
  (it was already present transitively via `@streamdown/code`; it is now a
  direct dependency).

The vendored tree is excluded from ESLint because its upstream React refs
predate this repo's React Compiler rules; the skin itself
(`components/skins/beui/thread.tsx`) is linted normally.

The composer remains the shell-owned `components/composer.tsx`: the registry
seam only replaces the thread slot, and `app/page.tsx` owns `onSend`/`onStop`.
`prompt-input` is vendored for the same beUI surface, but the skin never
mounts a second composer or touches the network.
