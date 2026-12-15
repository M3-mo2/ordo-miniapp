"use client";

// The body of one assistant reply: Markdown prose, settled and in-flight tool
// cards, and the step timeline. It is loaded after the chat shell (a reply is
// not on the first paint), which keeps the Markdown/parse/tool-card code out of
// the route's initial chunk while the thread shell stays synchronous.

import {
  Fragment,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { MessageResponse } from "@/components/ai-elements/message";
import { createLazyWidget } from "@/components/lazy-widget";
import {
  activeFileTool,
  fileToolAction,
  isFileToolCall,
  liveToolAction,
  type LiveTool,
} from "@/lib/live-tools";
import { languageFromFilename } from "@/lib/tool-display";
import { toTimelineBlocks } from "@/lib/tool-timeline";
import type { ToolResult } from "@/lib/types";

const liveToolCard = createLazyWidget(
  () => import("@/components/live-tool-card"),
  (mod) => mod.LiveToolCard,
);
const sessionTimeline = createLazyWidget(
  () => import("@/components/session-timeline"),
  (mod) => mod.SessionTimeline,
);
const toolFileCard = createLazyWidget(
  () => import("@/components/tool-file-card"),
  (mod) => mod.ToolFileCard,
);

const LiveToolCard = liveToolCard.Component;
const SessionTimeline = sessionTimeline.Component;
const ToolFileCard = toolFileCard.Component;

/** Warm the cards used inside a reply (tests call this with the thread preload). */
export function preloadAssistantChunks(): Promise<unknown> {
  return Promise.all([
    liveToolCard.preload(),
    sessionTimeline.preload(),
    toolFileCard.preload(),
  ]);
}

/**
 * Renders one assistant turn in the order the model wrote it. `toTimelineBlocks`
 * splits the reply into prose, standalone file cards, and runs of generic tool
 * sections; each prose block goes through `MessageResponse` with `dir="auto"`
 * (the mixed Arabic/English bidi fix), each file card renders its own
 * `ToolFileCard`, and each generic tool run becomes a collapsed
 * `SessionTimeline` pinned LTR so its technical content never mirrors. Only the
 * turn's final block is marked streaming, so a settled reply never keeps
 * shimmering.
 *
 * The turn's in-flight tool cards (`liveTools`, docs §5 "Live tool calls") are
 * keyed into the SAME flat child list as the settled blocks. File cards use the
 * key `file:{ordinal}`; the single active live card takes its own file-card
 * ordinal (settled file blocks so far + its position among the live file tools)
 * and its settled successor reuses that same key, so React reconciles one DOM
 * node across the handover (no remount, no entrance re-fire, no position hop) —
 * and the key does not depend on which concurrent file lands first, so an
 * earlier file settling first cannot bump the live card. Every other live tool
 * (generic tools, and the earlier concurrent file tools) folds into one
 * `LiveToolCard` tail keyed `live:rest`.
 */
/**
 * The most of one reply that is laid out as Markdown at once. Past this the
 * whole-reply parse/render is the thing that freezes the tab (a 4 MB answer
 * OOMs the renderer), so the tail is held back behind an explicit control and
 * the user can still ask for it.
 */
const REPLY_RENDER_LIMIT = 256_000;

export function AssistantReply({
  content,
  tools,
  liveTools,
  streaming,
  conversationId,
}: {
  content: string;
  tools?: ToolResult[];
  liveTools?: readonly LiveTool[];
  streaming: boolean;
  conversationId?: string | null;
}) {
  const [showFull, setShowFull] = useState(false);
  const overLimit = content.length > REPLY_RENDER_LIMIT && !showFull;
  const visibleContent = overLimit
    ? content.slice(0, REPLY_RENDER_LIMIT)
    : content;
  const blocks = useMemo(
    () => toTimelineBlocks(visibleContent, tools, { streaming }),
    [visibleContent, tools, streaming],
  );

  // A live file tool whose settled section already rendered must never appear
  // again: match it by the same identity the settled card carries (name +
  // filename), consuming one settled occurrence per live card. This drops a
  // stale card left behind if the stream failed to redeem it (so one file can
  // never show as both done and running) while still allowing the same tool to
  // run the same file again later in the turn.
  const settledFileCounts = new Map<string, number>();
  blocks.forEach((block) => {
    if (block.type === "toolFileCard") {
      const identity = `${block.name}\u0000${block.display.filename}`;
      settledFileCounts.set(identity, (settledFileCounts.get(identity) ?? 0) + 1);
    }
  });
  const unredeemedSettled = new Map(settledFileCounts);
  const visibleLiveTools = (liveTools ?? []).filter((tool) => {
    if (!isFileToolCall(tool)) return true;
    const identity = `${tool.name}\u0000${tool.filename ?? ""}`;
    const remaining = unredeemedSettled.get(identity) ?? 0;
    if (remaining > 0) {
      unredeemedSettled.set(identity, remaining - 1);
      return false;
    }
    return true;
  });

  // The one file tool still being written (at most one rendered active, see
  // `LiveToolCard`).
  const active = activeFileTool(visibleLiveTools);

  let lastToolsIndex = -1;
  blocks.forEach((block, index) => {
    if (block.type === "tools") lastToolsIndex = index;
  });

  // Stable content-derived keys: a held-back tool section is released when its
  // terminator lands, which shifts every later block index. Keying by index
  // remounted (and re-highlighted) the neighbours; keying by the block's own
  // identity does not.
  const firstLineKey = (text: string, index: number) => {
    const line = text.trimStart().split("\n", 1)[0] ?? "";
    let hash = 5381;
    for (let i = 0; i < line.length; i += 1) {
      hash = ((hash * 33) ^ line.charCodeAt(i)) >>> 0;
    }
    // The index is the tiebreaker: two blocks that begin with the same line
    // ("Sure,", an empty line) must not collide on one key and remount.
    return `p:${hash.toString(36)}:${index}`;
  };
  let toolRun = 0;

  // A flat, stably-keyed child list instead of nested wrappers. File cards are
  // keyed by their **ordinal among file cards** (`file:0`, `file:1`, …), not by
  // block index. The live card's key is its own file-card ordinal (settled file
  // blocks so far + its position — it is the LAST file tool — among the live
  // file tools): this does not depend on WHICH file is active, so when an
  // earlier concurrent file's section lands first, its settled card takes the
  // next ordinal and the still-active card keeps its own key, with no remount.
  // When the active card's own section lands it collides on its ordinal and
  // React reconciles the SAME DOM node (no remount, no entrance re-fire, no
  // position hop). Every other live tool folds into one tail `LiveToolCard`
  // (`live:rest`).
  // Each item carries whether it is the one in-progress file card, so the
  // final order is decided by state (a stable partition) rather than by push
  // order. A future block insertion can therefore never put a running card
  // above a finished one again.
  type Item = { key: string; node: ReactNode; running: boolean };
  const items: Item[] = [];
  let fileOrdinal = 0;

  blocks.forEach((block, index) => {
    if (block.type === "prose") {
      items.push({
        key: firstLineKey(block.text, index),
        node: (
          <div
            data-testid="message-prose"
            className="w-full min-w-0 break-words [overflow-wrap:anywhere] [word-break:break-word]"
          >
            <MessageResponse dir="auto">{block.text}</MessageResponse>
          </div>
        ),
        running: false,
      });
      return;
    }
    if (block.type === "toolFileCard") {
      const { display } = block;
      const key = `file:${fileOrdinal++}`;
      // The settled card is never "writing": its file is done, so the name is a
      // clear white (no shimmer) and the body folds shut — `ToolFileCard` closes
      // on settle by default (even a single file), so the thread stays compact.
      // The header remains a toggle to reopen the code.
      items.push({
        key,
        node: (
          <ToolFileCard
            display={display}
            code={display.action === "edit" ? "" : display.content}
            language={display.language}
            conversationId={conversationId}
          />
        ),
        running: false,
      });
      return;
    }
    if (block.type === "toolFileError") {
      const key = `file:${fileOrdinal++}`;
      items.push({
        key,
        node: (
          <ToolFileCard
            filename={block.filename}
            code=""
            language="text"
            action={fileToolAction(block.name)}
            conversationId={conversationId}
            error={{ code: block.code, details: block.details }}
          />
        ),
        running: false,
      });
      return;
    }
    const key = `tools:${toolRun++}`;
    items.push({
      key,
      node: (
        <SessionTimeline
          steps={block.steps}
          stats={block.stats}
          streaming={streaming && index === lastToolsIndex}
        />
      ),
      running: false,
    });
  });

  // The active live file card's ordinal among **file cards** (settled blocks so
  // far + the live file tools that precede it). Because the active card is the
  // LAST file tool, it settles last, so this ordinal is stable while earlier
  // concurrent file tools settle beneath it — and equals its final settled
  // ordinal, so its key collides with its settled successor and React keeps the
  // DOM node (no remount, no entrance re-fire, no position hop).
  const liveFileCount = visibleLiveTools.filter(isFileToolCall).length;
  const activeFileOrdinal = active ? fileOrdinal + liveFileCount - 1 : -1;

  // The active live file card, keyed by its own file-card ordinal. It is
  // rendered at the END of the flat list: while streaming, the trailing
  // `## Tool:` section is held back by `toTimelineBlocks` (so nothing is
  // duplicated), and this is exactly the slot the settled card will take. Using
  // the count above (rather than the last tool block's position) means the card
  // never lands above trailing narration and then hops.
  if (active) {
    items.push({
      key: `file:${activeFileOrdinal}`,
      node: (
        <ToolFileCard
          filename={active.filename}
          code={active.code}
          oldString={active.oldString}
          newString={active.newString}
          language={languageFromFilename(active.filename)}
          action={liveToolAction(active)}
          conversationId={conversationId}
          active
          entered={false}
        />
      ),
      running: true,
    });
  }

  // The remaining live activity: every generic tool, plus any file tool that is
  // not the active one. `LiveToolCard` renders earlier file tools as resting
  // (done-looking) cards above the active one. The stable partition below keeps
  // them there even if a settled block is later pushed in between.
  if (visibleLiveTools.length > 0) {
    items.push({
      key: "live:rest",
      node: <LiveToolCard tools={visibleLiveTools} activeTool={active ?? null} />,
      running: false,
    });
  }

  // State, not arrival, decides the order: every non-running child keeps its
  // chronological position, and the one running card is appended last. The
  // stable sort (with the original index as the tie-break) makes this
  // independent of how the items were pushed.
  const orderedItems = items
    .map((item, index) => ({ item, index }))
    .sort(
      (a, b) =>
        Number(a.item.running) - Number(b.item.running) || a.index - b.index,
    )
    .map(({ item }) => item);

  return (
    <div className="flex w-full min-w-0 flex-col gap-3">
      {orderedItems.map((item) => (
        <Fragment key={item.key}>{item.node}</Fragment>
      ))}
      {overLimit ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>
            This answer is long, so only the first{" "}
            {Math.round(REPLY_RENDER_LIMIT / 1000)}k characters are shown.
          </span>
          <button
            type="button"
            data-testid="show-full-answer"
            onClick={() => setShowFull(true)}
            className="rounded-md border border-border px-2 py-0.5 font-medium text-foreground underline-offset-2 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Show full answer
          </button>
        </div>
      ) : null}
    </div>
  );
}
