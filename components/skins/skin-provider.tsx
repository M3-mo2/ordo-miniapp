"use client";

import { createContext, useContext, type ReactNode } from "react";
import { DEFAULT_SKIN, type SkinName } from "@/lib/skins";

// The server (root layout) resolves the skin from the request, then hands the
// already-resolved name to this provider. Client code never reads the httpOnly
// preview cookie itself.

const SkinContext = createContext<SkinName>(DEFAULT_SKIN);

export function SkinProvider({
  skin,
  children,
}: {
  skin: SkinName;
  children: ReactNode;
}) {
  return <SkinContext.Provider value={skin}>{children}</SkinContext.Provider>;
}

export function useSkin(): SkinName {
  return useContext(SkinContext);
}
