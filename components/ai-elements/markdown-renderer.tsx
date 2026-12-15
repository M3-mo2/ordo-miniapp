"use client";

// components/ai-elements/markdown-renderer.tsx — the on-demand Markdown engine.
//
// This file is the only static importer of `streamdown`, and it is loaded via a
// dynamic import from `message.tsx`, so the chat shell can hydrate without the
// Markdown parser in its initial route chunk. It does NOT import
// `@streamdown/code`; `lib/markdown-code.ts` loads Shiki only once a message
// actually contains a fenced code block.

import { Component, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  Streamdown,
  type CodeHighlighterPlugin,
  type Components,
  type StreamdownProps,
} from "streamdown";
import { cn } from "@/lib/cn";
import { hasFencedCodeBlock, loadCodePlugin } from "@/lib/markdown-code";
import { clampMarkdownNesting } from "@/lib/markdown-nesting";
import { httpsUrl } from "@/lib/url";

/**
 * Model-supplied images never auto-fetch. An <img src="https://…"> beacon is
 * an IP/User-Agent/timing leak and a per-user tracking pixel, so the reply
 * renders a clearly labelled link instead; the browser only touches the host
 * when the reader clicks it. `rel="noopener noreferrer nofollow"` keeps the new
 * page out of `window.opener` and `referrerPolicy="no-referrer"` keeps the
 * app's origin out of that first request. The CSP's `img-src 'self'` is the
 * second layer if any future renderer forgets this.
 *
 * Non-http(s) values (javascript:, data:, blob:) stay inert text, as before.
 */
function ModelImage({
  src,
  alt,
  title,
}: {
  src?: unknown;
  alt?: unknown;
  title?: unknown;
}) {
  const href = httpsUrl(src);
  const altText = typeof alt === "string" ? alt : "";
  const titleText = typeof title === "string" ? title : undefined;
  const label = altText.trim() || "Image";
  if (!href) {
    return (
      <span className="text-sm text-muted-foreground">[{label} blocked]</span>
    );
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      referrerPolicy="no-referrer"
      title={titleText ?? href}
      data-testid="markdown-image-placeholder"
      className="inline-flex max-w-full items-center text-sm text-muted-foreground underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      [{label} — open image]
    </a>
  );
}

const SAFE_COMPONENTS: Components = {
  img: ({ src, alt, title }) => (
    <ModelImage src={src} alt={alt} title={title} />
  ),
};

/**
 * A parser throw must never blank the thread or start a reconnect loop. The
 * fallback is the same reply as escaped plain text (React text nodes are not
 * parsed as HTML), and because it reads the current `fallbackText`, a reply
 * that is still streaming keeps updating instead of freezing on one frame.
 * The boundary is per rendered block, so the rest of the conversation is
 * untouched.
 */
class MarkdownErrorBoundary extends Component<
  {
    children: ReactNode;
    fallbackText: string;
    className?: string;
    dir?: string;
  },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    console.error("Markdown renderer failed; showing escaped plain text.", error);
  }

  render(): ReactNode {
    if (this.state.failed) {
      return (
        <div
          dir={this.props.dir}
          data-markdown-fallback=""
          data-testid="markdown-error-fallback"
          className={cn(
            "size-full whitespace-pre-wrap break-words text-base leading-relaxed [unicode-bidi:plaintext]",
            this.props.className,
          )}
        >
          {this.props.fallbackText}
        </div>
      );
    }
    return this.props.children;
  }
}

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
  dir,
  ...props
}: MarkdownRendererProps) {
  const safeMarkdown = useMemo(
    () => clampMarkdownNesting(children),
    [children],
  );
  const needsCode = useMemo(
    () => hasFencedCodeBlock(safeMarkdown),
    [safeMarkdown],
  );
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
    <MarkdownErrorBoundary
      fallbackText={safeMarkdown}
      className={className}
      dir={dir}
    >
      <Streamdown
        className={cn(
          "size-full break-words [overflow-wrap:anywhere] [word-break:break-word] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
          className,
        )}
        plugins={plugins}
        shikiTheme={[CODE_THEMES[0], CODE_THEMES[1]]}
        {...props}
        dir={dir}
        components={SAFE_COMPONENTS}
      >
        {safeMarkdown}
      </Streamdown>
    </MarkdownErrorBoundary>
  );
}
