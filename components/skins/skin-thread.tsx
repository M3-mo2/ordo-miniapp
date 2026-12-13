"use client";

// The single slot the shell renders where `ChatThread` used to sit. It reads
// the server-resolved skin from context and hands the *same props object* to
// the registered thread, so a skin only changes presentation, never data.

import { SKINS, type SkinThreadProps } from "@/components/skins/registry";
import { useSkin } from "@/components/skins/skin-provider";

export function SkinThread(props: SkinThreadProps) {
  const skin = useSkin();
  const { Thread } = SKINS[skin] ?? SKINS.default;
  return <Thread {...props} />;
}
