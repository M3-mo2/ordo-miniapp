"use client";

// components/ai-elements/markdown-renderer.tsx — the on-demand Markdown engine.
//
// This file is the only static importer of `streamdown`, and it is loaded via a
// dynamic import from `message.tsx`, so the chat shell can hydrate without the
// Markdown parser in its initial route chunk. It does NOT import
// `@streamdown/code`; `lib/markdown-code.ts` loads Shiki only once a message
// actually contains a fenced code block.

import { useEffect, useMemo, useState } from "react";
import {
  Streamdown,
  type CodeHighlighterPlugin,
  type Components,
  type StreamdownProps,
} from "streamdown";
import { cn } from "cn";
import { hasFencedCodeBlock, loadCodePlugin } from "@/lib/markdown-code";
import { httpsUrl } from "@/lib/url";

/**
 * Second layer for markdown images. Streamdown's own `img` renderer loads every
 * remote image the model writes (`![](https://…)`) on arrival — leaking the
 * reader's IP and timing to a host the reply chose — and its failed-download
 * fallback calls `window.open(url, "_blank")` with no features, handing that
 * page `window.opener` (reverse tabnabbing). This override keeps normal
 * images, pins them to absolute http(s), cuts the referrer, lazy-loads, and
 * shows a label for anything else. It also removes the download control.
 * hast-util-sanitize still runs first and is untouched.
 */
const SAFE_COMPONENTS: Components = {
  img: ({ src, alt, title }) => {
    const href = httpsUrl(src);
    const label = (alt ?? "").trim() || "Image";
    if (!href) {
      return (
        <span className="text-sm text-muted-foreground">[{label} blocked]</span>
      );
    }
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={href}
        alt={alt ?? ""}
        title={title}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        className="max-w-full rounded-lg"
      />
    );
  },
};

/**
 * The `[light, dark]` Shiki themes. The app is always dark, so the second entry
 * is the one that renders; the first is only a fallback for the light scheme a
 * non-`.dark` context would use.
 */
const CODE_THEMES = ["github-light", "github-dark"] as const;

export type MarkdownRendererProps = Omit<StreamdownProps, "children"> & {
  children: string;
};

/**
 * Streamdown wrapper. The Shiki plugin is stateful because it arrives
 * asynchronously: a fenced code block renders as plain monospace code until the
 * plugin resolves, then highlights in place. Plain messages never start that
 * import at all.
 */
export function MarkdownRenderer({
  children,
  className,
  ...props
}: MarkdownRendererProps) {
  const needsCode = useMemo(() => hasFencedCodeBlock(children), [children]);
  const [codePlugin, setCodePlugin] = useState<CodeHighlighterPlugin | null>(
    null,
  );

  useEffect(() => {
    if (!needsCode || codePlugin) return;
    let alive = true;
    loadCodePlugin()
      .then((plugin) => {
        if (alive) setCodePlugin(plugin);
      })
      .catch(() => {
        // Keep rendering unhighlighted code; the reply is still readable.
      });
    return () => {
      alive = false;
    };
  }, [needsCode, codePlugin]);

  const plugins = codePlugin ? { code: codePlugin } : undefined;

  return (
    <Streamdown
      className={cn(
        "size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        className,
      )}
      plugins={plugins}
      shikiTheme={[CODE_THEMES[0], CODE_THEMES[1]]}
      {...props}
      components={SAFE_COMPONENTS}
    >
      {children}
    </Streamdown>
  );
}
