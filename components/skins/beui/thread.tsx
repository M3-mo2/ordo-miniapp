"use client";

// Task 2 replaces this module with the real beUI skin. Until then the lazy
// `beui` loadable resolves here: it renders the default thread under a marker
// (`data-testid="beui-skin-placeholder"`) so the preview wiring is testable,
// and removes the marker in the same change that adds the real skin.

import type { ComponentProps } from "react";
import { ChatThread } from "@/components/chat-thread";

export default function BeuiSkinPlaceholder(
  props: ComponentProps<typeof ChatThread>,
) {
  return (
    <div data-testid="beui-skin-placeholder" className="flex min-h-0 flex-1 flex-col">
      <ChatThread {...props} />
    </div>
  );
}
