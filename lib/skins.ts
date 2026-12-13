// Which chat UI to render. This module is pure: no React, no `next/*`, so it
// can run on the server (cookie + env), in a route handler, and in tests.
//
// Resolution order, highest priority first:
//   1. explicit `?skin=` query — only while the preview flag is on
//   2. the `ordo_skin` cookie set by `GET /api/skin`
//   3. the build-time `NEXT_PUBLIC_UI_SKIN` env value
//   4. `default`
//
// An unknown name at any level is skipped, never thrown; resolving a name is
// independent of whether that skin's module exists yet.

export const SKIN_NAMES = ["default", "beui"] as const;
export type SkinName = (typeof SKIN_NAMES)[number];
export const DEFAULT_SKIN: SkinName = "default";

/** The trimmed value when it names a known skin, otherwise `null`. */
function asSkinName(value: string | null | undefined): SkinName | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return (SKIN_NAMES as readonly string[]).includes(trimmed)
    ? (trimmed as SkinName)
    : null;
}

export function resolveSkin(input: {
  /** `process.env.NEXT_PUBLIC_UI_SKIN`. */
  env?: string | null;
  /** The `ordo_skin` cookie value. */
  cookie?: string | null;
  /** An explicit `?skin=` value (preview only). */
  query?: string | null;
  /** `process.env.NEXT_PUBLIC_SKIN_PREVIEW === "1"`. */
  previewEnabled?: boolean;
}): SkinName {
  if (input.previewEnabled === true) {
    const query = asSkinName(input.query);
    if (query !== null) return query;
  }

  const cookie = asSkinName(input.cookie);
  if (cookie !== null) return cookie;

  const env = asSkinName(input.env);
  if (env !== null) return env;

  return DEFAULT_SKIN;
}
