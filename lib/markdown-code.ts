// lib/markdown-code.ts — lazy Shiki loading for the markdown renderer.
//
// `@streamdown/code` pulls in Shiki (a few hundred KB) at module load. A reply
// with no fenced code never needs it, so this module is the only importer and
// it uses a dynamic import: the highlighter stays out of the markdown-renderer
// chunk until a message actually opens a fence. The promise is cached so every
// message shares one import (and one highlighter) no matter how many code
// blocks the thread has.

import type { CodeHighlighterPlugin } from "streamdown";

/**
 * True when `text` contains the opening line of a fenced code block (``` or
 * ~~~). The closing fence is deliberately not required: while a reply streams
 * the opening fence arrives first, and that is when the highlighter should
 * start loading. Inline code (`backtick`) never matches because a fence needs
 * at least three markers at the start of a line.
 */
export function hasFencedCodeBlock(text: string): boolean {
  return /(^|\n)[ \t]{0,3}(?:`{3,}|~{3,})[^\n]*(\n|$)/.test(text);
}

let codePluginPromise: Promise<CodeHighlighterPlugin> | null = null;

/**
 * Loads the Shiki-backed Streamdown plugin once. Callers render unhighlighted
 * code until it resolves (Streamdown supports a missing plugin), so this never
 * blocks the stream.
 */
export function loadCodePlugin(): Promise<CodeHighlighterPlugin> {
  codePluginPromise ??= import("@streamdown/code").then((mod) => mod.code);
  return codePluginPromise;
}

/** Test-only: forget the cached import so a mock can observe it again. */
export function resetCodePluginCacheForTests(): void {
  codePluginPromise = null;
}
