// lib/attachments.ts — pure helpers for an `attachment` frame's display.
//
// docs/miniapp-api.md §5 "Attachments": each frame carries `filename`, `size`
// (bytes), `zipped` and `count` only. This module turns those numbers into the
// strings the download list shows — no DOM, no `next/*`, so it is unit-testable
// and shared by the component and any future caller.

import type { Attachment, ToolResult } from "@/lib/types";

/** UTF-8 byte length of a string (a create display only carries characters). */
function byteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

/**
 * The individual files a turn produced, derived from its structured tool
 * displays. For three or more files the contract sends only the ZIP attachment,
 * so this is what lets the list still offer each file beside the archive (the
 * newest version per filename, in tool-call order).
 */
export function producedFilesFromTools(
  tools?: readonly ToolResult[],
): Attachment[] {
  const files = new Map<string, Attachment>();
  for (const tool of tools ?? []) {
    const display = tool.display;
    if (!display || (display.action !== "create" && display.action !== "edit")) {
      continue;
    }
    const size =
      display.action === "create" ? byteLength(display.content) : undefined;
    const existing = files.get(display.filename);
    if (existing) {
      if (size !== undefined) existing.size = size;
      continue;
    }
    files.set(display.filename, {
      filename: display.filename,
      ...(size !== undefined ? { size } : {}),
      zipped: false,
      count: 1,
    });
  }
  return [...files.values()];
}

/**
 * Formats a byte count as the short human string the download row shows
 * (`812 B`, `12 KB`, `2.1 MB`). Binary units (1024) match what a file manager
 * reports. One decimal is kept only when it adds information (`2.1 MB`, not
 * `2.0 MB`); bytes are always whole.
 */
export function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} ${units[unit]}`;
  const rounded = Math.round(value * 10) / 10;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return `${text} ${units[unit]}`;
}

/**
 * The secondary line under a download row's name: the size, plus a file count
 * for a bundle (`12 KB · 3 files`). An as-is file is just its size.
 */
export function attachmentSubtitle(size: number, zipped: boolean, count: number): string {
  const sizeLabel = formatBytes(size);
  if (zipped && count > 1) {
    return `${sizeLabel} · ${count} files`;
  }
  return sizeLabel;
}
