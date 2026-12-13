"use client";

// The skin registry: a resolved `SkinName` -> the component that renders the
// thread. `default` is the current `ChatThread`, unchanged and imported
// directly (identity is asserted in the tests, so a fork fails there).
//
// Every other skin is loaded lazily: `next/dynamic` with `ssr: false` keeps its
// chunk out of the first-load HTML for the default path. Until Task 2 lands,
// the `beui` loadable points at a placeholder that renders the default thread
// with a marker attribute (see `components/skins/beui/thread.tsx`).

import dynamic from "next/dynamic";
import type { ComponentProps, ComponentType } from "react";
import { ChatThread } from "@/components/chat-thread";
import type { SkinName } from "@/lib/skins";

/** The exact props today's `ChatThread` accepts. */
export type SkinThreadProps = ComponentProps<typeof ChatThread>;
export type SkinThread = ComponentType<SkinThreadProps>;

const BeuiThread = dynamic(
  () => import("@/components/skins/beui/thread"),
  { ssr: false },
) as unknown as SkinThread;

export const SKINS: Record<SkinName, { Thread: SkinThread }> = {
  default: { Thread: ChatThread },
  beui: { Thread: BeuiThread },
};
