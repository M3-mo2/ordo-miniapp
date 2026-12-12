# Tool-call UI issues — investigation report

**Scope:** live/settled tool-card streaming in the Ordo Mini App (SSE `tool_call` / `tool_delta` / `status` / `tool_result` / `delta`). Read-only analysis; every claim is verified against the code with `path:line`.
**Method:** traced the whole turn state machine (`hooks/use-chat-stream.ts`), the accumulator (`lib/live-tools.ts`), the parsers (`lib/sse.ts`, `lib/tool-calls.ts`, `lib/tool-timeline.ts`), the renderers (`components/live-tool-card.tsx`, `components/tool-file-card.tsx`, `components/chat-thread.tsx`), the CSS (`app/globals.css`), the vendored `streamdown@2.7.1` and `use-stick-to-bottom`, the docs, and the tests.

## Problem summary

| # | Title | Severity | User symptom |
|---|-------|----------|--------------|
| 1 | Multiple live file cards render concurrently | **High** | "Two cards appear with writing in them" |
| 2 | Live→settled handover remounts the card (entrance re-fire + position hop) | **High** | "The cards come suddenly" |
| 3 | Code reveal is not smooth: full re-parse + async Shiki re-highlight per fragment | **High** | "The code writing doesn't appear smoothly" |
| 4 | Inner auto-scroll fights the outer stick-to-bottom; `max-h-36` churn | **Med** | "Scrolling happens in a strange or not smooth way" |
| 5 | `autoSettle` 800 ms fold re-triggers outer reflow | **Med** | Sudden collapse / weird scrolling |
| 6 | `dropCompletedLiveTools` redeems at the *heading*, not the section end | **Low** | Early handover / possible jump |
| 7 | Round/`i` scoping edge cases (seed↔round collision, un-redeemable ghosts) | **Low** | Ghost rows (theoretical) |
| 8 | `seeded` placeholder churn | **Low** | Minor flash |
| 9 | Whole-reply re-parse on every `delta` (O(n²)) | **Med** | Compounds #3/#4 jank |

---

## Problem 1 — Multiple live file cards render concurrently

**Severity: High.**
**Symptom:** "Two cards appear with writing in them inside the time" — two live file cards writing code at once.

**Root cause (verified).** A single assistant message can contain several tool calls, each with its own wire `i`, and both are accumulated and rendered simultaneously. The accumulator creates one entry per index and never serializes them:

`lib/live-tools.ts:91`
```ts
const at = calls.findIndex((call) => call.index === index);
if (at === -1) {
  return [...calls, { index, name, args, code: "", seeded: false }];
}
```
`lib/live-tools.ts:182-188` derives **every** call; `components/live-tool-card.tsx:60-73` maps **all** of them:
```tsx
{tools.map((tool) => {
  if (FILE_TOOLS.has(tool.name)) {
    return (
      <ToolFileCard key={tool.index} ... active />   // <-- every file tool is active
    );
  }
```
The hook commits the full list on every `tool_call`/`tool_delta` (`hooks/use-chat-stream.ts:412-419` and `:425-431`). The wire emits `tool_call`+`tool_delta` for call 0, then for call 1, **both before `status`** (docs/miniapp-api.md §5 "Live tool calls": `tool_delta` is "interleaved with the `tool_call` frames of the same call, **before** that round's `status`/result frames"). So from the moment call 1's first fragment lands, *both* `LiveTool` entries exist and *both* render `ToolFileCard … active`, each with its own entrance animation and its own auto-scrolling inner window.

**This is NOT the round-scoping bug described in hypothesis A.** `scopedIndex = liveRoundRef.current * 1000 + i` (`hooks/use-chat-stream.ts:264`) and `liveRoundRef` advances on `status` (`:474`) *after* the round's frames, so cards from different rounds do get distinct keys. The duplication is genuinely concurrent same-round calls — the scoping is doing its job. (See "Refuted", hypothesis F.)

**Why it produces the symptom.** `LiveToolCard` has no "one active file at a time" notion. With 2–3 file tools in a round the thread shows 2–3 stacked `ToolFileCard`s, all writing, all animating, all auto-scrolling → exactly the reported "two cards at once".

**Proposed fix (minimal).** In `components/live-tool-card.tsx`, render at most **one** active file card and fold the rest to a resting row. Concretely, in the `tools.map` (`:60`), compute `const activeFileIndex = last index whose FILE_TOOLS.has(name)`, and render every *earlier* file tool as a collapsed/`active={false}` card (or a compact "Creating <file>…" row), keeping only the latest `active`. This gives sequential-looking writes without touching the wire contract.

**How to verify.** Add a `live-tool-card.test.tsx` case with two `create_file` tools and assert exactly one `data-state="running"` `tool-file-card` (and the earlier one is `data-state="done"`). Also add a hook test: two `tool_call` frames `i:0`/`i:1` in one round → `liveTools` has length 2 and exactly one renders active.

---

## Problem 2 — Live→settled handover remounts the card (entrance animation re-fires and the card hops position)

**Severity: High.**
**Symptom:** "The cards come suddenly" — the card pops/jumps instead of settling in place.

**Root cause (verified).** The live card and the settled card are two *different React elements in two different positions*, so React cannot preserve the DOM node across handover; the new node re-runs the mount animation in `components/tool-file-card.tsx:167`:
```tsx
"fade-in slide-in-from-bottom-1 animate-in fill-mode-both duration-300 motion-reduce:animate-none",
```
- The **settled** card is rendered inline inside `AssistantReply`'s block list: `components/chat-thread.tsx:161-173`
  ```tsx
  if (block.type === "toolFileCard") {
    return <ToolFileCard key={index} display={display} code={...} autoSettle={autoSettle} />;
  }
  ```
- The **live** card is appended once, at the *tail of the whole reply*, inside a wrapper: `components/chat-thread.tsx:184`
  ```tsx
  {liveTools && liveTools.length > 0 ? <LiveToolCard tools={liveTools} /> : null}
  ```

Different parents (`LiveToolCard`'s `<div>` vs. the flex column) and different keys (`tool.index` vs. `block index`) ⇒ guaranteed remount at handover ⇒ `animate-in … duration-300` replays ⇒ "pop".

Worse, the tail slot only equals the settled slot when the tool section is the **last** block. When the model narrates **after** the tool (very common), `toTimelineBlocks` (`lib/tool-timeline.ts:167-196`) inserts the settled card *between* the two prose blocks, while the live card sat *below* the trailing prose. So the card also **jumps up** by the height of the trailing prose. The comment claiming the tail is "the same slot the settled card takes" (`components/chat-thread.tsx:125-130`) holds only for the single-tool-tail case.

**Why it produces the symptom.** Handover = unmount old + mount new. The 300 ms `slide-in-from-bottom-1` mount animation is designed for *entering* content; re-firing it at handover reads as "the card suddenly appears/leaps".

**Proposed fix (minimal).**
1. Render the live card in the *same* slot as its future settled card. In `AssistantReply`, when the last parsed block is a `toolFileCard` (or a `tools` block) whose identity matches a live tool, render the live card as that block *instead of* appending at the tail — i.e. move the `LiveToolCard` render into `blocks.map`. Practically: if `liveTools` is non-empty and the last block is a tool block, render the live card as the continuation of that block (or below the last block but above any trailing prose).
2. Suppress the entrance animation on handover: add a prop (e.g. `settle`/`entered`) to `ToolFileCard` and drop `animate-in` when a matching live card just vanished, so the same visual position is retained without replaying the slide.

**How to verify.** Add a `chat-thread.test.tsx` case with content `"Let me create it.\n\n## Tool: create_file … <!-- /tool -->\n\nDone."` and `liveTools` present; assert the live card and (after the section lands) the settled card occupy the same document position relative to the trailing prose. Add a `tool-file-card.test.tsx` assertion that a `settle` card has no `animate-in` class.

---

## Problem 3 — Code reveal is not smooth: full re-parse + async Shiki re-highlight per fragment

**Severity: High.**
**Symptom:** "The code writing doesn't appear smoothly" — janky/stuttery, not a typewriter.

**Root cause (verified, several compounding causes).**

(a) **`isAnimating`/`mode` do not smooth anything.** `components/tool-file-card.tsx:277`:
```tsx
<MessageResponse mode={active ? "streaming" : "static"} isAnimating={active}>
```
`components/ai-elements/message.tsx:108-121` only forwards `className/plugins/shikiTheme/children`, so **`animated` is never set**. In `streamdown@2.7.1`, `isAnimating` alone (without `animated`) only disables the copy controls and fires `onAnimationStart/End` (see `node_modules/streamdown/dist/index.d.ts:604-611,687-690`). There is no per-word/typewriter effect — the code simply **teleports** to its new state on every fragment. Streamdown's own `caret` prop is also unused here (the blinking caret is a CSS pseudo-element on the *filename*, `app/globals.css:304-314`, not on the code).

(b) **Every fragment re-highlights the entire code so far.** `code` grows monotonically (`lib/live-tools.ts:135-139`), producing a new full fenced string via `toCodeFence` (`lib/tool-display.ts:206-214`), which re-renders `MessageResponse` (memo compares `children`, `message.tsx:120`). Streamdown re-runs its markdown/shiki pipeline on the whole string each time; `@streamdown/code`'s highlighted body is a `lazy()`/`Suspense` component (`node_modules/streamdown/dist/chunk-7TTQLYRW.js:5`), so a first-time language shows the plain fallback then swaps in highlighted output → a flash, and the cost is O(n²) over the file.

(c) **The whole reply is re-parsed on every `delta`.** `hooks/use-chat-stream.ts:247-253` calls `alignToolResults(content, toolResults)` (which re-runs `parseToolCalls` over the entire cumulative reply, `lib/tool-calls.ts:149-168`) on **every** delta, and `AssistantReply` re-runs `toTimelineBlocks` (`components/chat-thread.tsx:145`). Each `delta` therefore re-parses and re-renders all of it — extra main-thread work competing with the highlight.

**Why it produces the symptom.** No smoothing + expensive synchronous re-highlight on every network fragment = visible stutter, and the async highlight landing after paint = flicker.

**Proposed fix (minimal / staged).**
1. For the *live* body, bypass Streamdown entirely and render a plain `<pre>` of the last N lines while `active` (see Problem 4's "last N lines" recommendation). This removes both the re-highlight and the layout thrash. Only render the highlighted Streamdown body once `active` is false.
2. If Streamdown must stay live, pass `animated` (Streamdown supports `animated` + `isAnimating`; see README/docs) so the text eases in, and throttle `commitLiveTools` (rAF-coalesce `tool_delta` frames in `hooks/use-chat-stream.ts:420-432`) so at most ~1 render/frame.
3. Memoize `alignToolResults`/`toTimelineBlocks` or only recompute when the parsed tool-section count changes.

**How to verify.** In `live-tool-card.test.tsx`, assert the live body is a plain `<pre>` and does not mount Streamdown. Add a hook test that many `tool_delta` frames coalesce (flush count ≤ frames). Manual: observe the code region — no flicker of unhighlighted→highlighted, no repeated scroll resets.

---

## Problem 4 — Inner auto-scroll fights the outer stick-to-bottom; `max-h-36` churn

**Severity: Med.**
**Symptom:** "Scrolling happens in a strange or not smooth way during this".

**Root cause (verified).**
- The inner code window re-pins itself on **every** width/height change and on **every** `code` change (`components/tool-file-card.tsx:126-139`):
  ```tsx
  const stick = () => { outer.scrollTop = outer.scrollHeight; };
  stick();
  if (!active) return;
  const observer = new ResizeObserver(stick);
  observer.observe(content);
  ```
  The effect's deps are `[active, code]`, so the observer is torn down and re-created on every fragment, and `stick()` is called both synchronously and on each async Shiki height change.
- The window is tiny: `max-h-36` (=9 rem ≈ 144 px, ~6–7 lines at `0.8125rem`/`1.7`, `components/tool-file-card.tsx:269-270`, `app/globals.css:267-276`), so it overflows almost immediately and re-pins constantly.
- The outer conversation independently auto-scrolls: `components/ai-elements/conversation.tsx:20-28` sets `initial="smooth" resize="smooth"`, and `use-stick-to-bottom` runs its **own** `ResizeObserver` on the content that re-scrolls on every positive resize (`node_modules/use-stick-to-bottom/dist/useStickToBottom.js:317-371`). Two independent observers drive two scroll containers from the same DOM mutations.
- Its wheel handler walks **up** from the target and stops at the first scrollable ancestor (`useStickToBottom.js:283-303`). The `[data-tool-code]` element is `overflow-auto`, so a wheel over the code never reaches the outer container and never escapes the outer lock — the user scrolls the inner box while the outer stays pinned.

**Why it produces the symptom.** While the card is under ~144 px the code growth pushes the card taller and the outer smoothly re-pins; once it fills, the inner box starts jumping to bottom on every fragment (instant `scrollTop=…`) while the outer is mid-animation. When the card later folds (Problem 5) the card shrinks, the outer observer sees a negative resize and re-locks. The net effect is two competing scrolls with different easing.

**Proposed fix (minimal).**
1. **Remove the inner scroll entirely while `active`** and instead render only the **last N lines** (e.g. `code.split("\n").slice(-N)`), so the card height is fixed and the outer never churns. This is the cleanest fix and also solves Problem 3's cost (no growing DOM).
2. If the inner window must scroll, drop the per-`code` observer (use a single observer installed once while `active`, keyed only on `active`) and use `behavior: "auto"` consistently with the outer.

**How to verify.** `tool-file-card.test.tsx`: render an active card with `max-h`/last-N-lines behavior and assert the rendered body contains only the tail lines and that the scroll container is not `overflow-auto` while active. Manual: stream a 100-line file and watch for churn.

---

## Problem 5 — `autoSettle` 800 ms fold re-triggers outer reflow

**Severity: Med.**
**Symptom:** Sudden collapse; contributes to "weird scrolling".

**Root cause (verified).** `components/tool-file-card.tsx:110-118`:
```tsx
const [manual, setManual] = useState<boolean | null>(null);
const [autoOpen, setAutoOpen] = useState(autoSettle);
useEffect(() => {
  if (!autoOpen) return;
  const timer = setTimeout(() => setAutoOpen(false), AUTO_SETTLE_MS);  // 800ms
  return () => clearTimeout(timer);
}, [autoOpen]);
const bodyVisible = hasBody && (active || (manual ?? autoOpen));
```
`autoSettle` is `isMessageStreaming` (`components/chat-thread.tsx:278`, defined `:230`). Because the settled card is a **fresh mount** (Problem 2) it always opens (`autoOpen=true`) then folds 800 ms later via a `grid-rows-[1fr]→[0fr]` transition (`tool-file-card.tsx:256-262`). That transition emits a stream of intermediate heights; the outer `StickToBottom` observer (`useStickToBottom.js:317-371`) fires on each, mixing smooth-outer + grid-inner timing. The 800 ms fold lands while the user is still reading.

Note the inconsistency hypothesis I raises: a history card passes `autoSettle=false` and starts folded, but a just-settled live card boots open then folds. That difference is intentional (the comment at `tool-file-card.tsx:104-109`), but combined with the remount it reads as a glitch, not a "collapse when done".

**Proposed fix (minimal).** Make the fold non-`autoSettle`-by-time: fold when the **turn** ends, or keep the card open until the user toggles it and only auto-fold after a longer idle (or not at all). At minimum, increase `AUTO_SETTLE_MS` and gate the fold on `!streaming` so a mid-turn fold never competes with the outer animation.

**How to verify.** `tool-file-card.test.tsx`: a card with `autoSettle` but `streaming=false` should stay open (or fold only via an explicit trigger). Add a test that the fold does not start while streaming.

---

## Problem 6 — `dropCompletedLiveTools` redeems at the heading, not the section end

**Severity: Low.**
**Symptom:** Possible early handover/jump (not a blank gap).

**Root cause (verified).** `hooks/use-chat-stream.ts:286-307` counts a `## Tool:` section as settled as soon as the **heading** parses:
```ts
for (const segment of parseToolCalls(content)) {
  if (segment.type === "tool") {
    totals.set(segment.name, (totals.get(segment.name) ?? 0) + 1);
  }
}
```
`parseToolCalls` opens a tool segment on the heading line (`lib/tool-calls.ts:112-117`), before `<!-- /tool -->`. So on the first `delta` carrying `\n\n## Tool: create_file\n`, the live card is dropped immediately. On the same render the settled `toolFileCard` block appears (the `tool_result` display already arrived and `alignToolResults` matches by name/order, `use-chat-stream.ts:247-253` / `lib/tool-calls.ts:149-168`), and the section count is already 1 so the position is stable — hence **no blank frame**, but the swap happens a few frames earlier than the user expects.

**Proposed fix (minimal).** Treat a section as settled only once its terminator (`TOOL_SECTION_END`, `lib/tool-calls.ts:57`) has arrived; `dropCompletedLiveTools` can additionally require `content.includes("<!-- /tool -->")` after the section start. Low priority — keep only if the early swap is visibly jarring.

**How to verify.** Hook test: a partial section (heading only, no `<!-- /tool -->`) must **not** drop the live card yet.

---

## Problem 7 — Round/`i` scoping edge cases

**Severity: Low.**
**Symptom:** Theoretical ghost/merge rows.

**Verified facts.** `liveRoundRef` starts at 0, advances on `status` *before* seeding (`use-chat-stream.ts:474-488`). Tool-call fragments for round N+1 arrive while `liveRoundRef.current == N`, so they scope to `N*1000+i`; seeds for round N are scoped to `N*1000+index` *after* the round advanced. This is consistent for the normal order and the tested seed path ("seeds a live card from `status`", `hooks/__tests__/use-chat-stream.test.ts:554-597`). **Main hypothesis F is refuted:** there is no round/`i` collision in the normal frame order.

**Residual edge cases (genuine but unlikely):**
- If a round is seeded (no `tool_call` at `status`), its seeds are keyed `N*1000`; a *later* round's fragments arriving before that round's own `status` also key `N*1000` (because the round only advances on `status`, `:474`). Per contract this can't happen (sections precede the next round's fragments), but it is not defended.
- A live card whose `name` never appears as a section name (e.g. empty/unknown name) is never redeemed and lingers until `endTurn` clears `liveTools` (`:318-321`). Docs say `tool_delta.name` is never empty, so this is defensive only.

**Proposed fix (minimal).** No change required for the reported symptoms. Optionally key live calls by a monotonic arrival counter instead of `round*1000+i`, making collisions impossible regardless of frame order.

---

## Problem 8 — `seeded` placeholder churn

**Severity: Low.**
**Symptom:** Minor flash in the rare seed path.

**Root cause.** On `status` with no fragments, seeds are added (`use-chat-stream.ts:478-488`); when fragments arrive they filter out `call.seeded && call.code === ""` (`:406-411`) and `applyToolCall` re-adds at the same scoped index. Because the index (and thus the React key `tool.index`, `live-tool-card.tsx:66`) is unchanged, React reconciles the same `ToolFileCard` — **no remount** — but the name flips `"Writing…"`→filename. Confirmed minor; hypothesis H is largely refuted (keyed reconciliation prevents an entrance re-fire).

**Proposed fix.** None needed; if desired, keep the seed's element and just patch its name.

---

## Problem 9 — Whole-reply re-parse per `delta` (O(n²))

**Severity: Med.** (compounds 3 and 4)
**Root cause.** `assistantTurn` runs `alignToolResults` (full `parseToolCalls`) on every delta (`hooks/use-chat-stream.ts:247-253`), and `toTimelineBlocks` re-parses in render (`components/chat-thread.tsx:145`). For a long reply this is quadratic.
**Fix.** Cache the parsed sections / align only when the section count changes; memoize `toTimelineBlocks` on `(content, tools)`.
**Verify.** A perf test or a `parseToolCalls` call-count assertion across N deltas.

---

## Refuted / partially-refuted hypotheses

- **A (round-scoping duplicates):** *Refuted as the cause.* `scopedIndex` and the `redeem`-by-occurrence logic are correct (`use-chat-stream.ts:264,286-307`; test `:599-705`). The real cause of "two cards" is concurrent same-round tool calls (Problem 1).
- **C (duplication / blank flash at handover):** *Refuted for duplication.* `commit` + `commitLiveTools` are batched (`use-chat-stream.ts:440-447`), so no frame holds both the live and settled card, and the settled card appears the same render the section parses → no blank. What *does* happen is a **remount + position hop** (Problem 2) — a related but distinct defect.
- **F (round/`i` collision):** *Refuted* in the normal order (see Problem 7); only contrived orderings collide.
- **H (placeholder flash / remount):** *Largely refuted* — the scoped key is stable, so React reconciles the same component (Problem 8).
- **D (jank):** *Confirmed*, with the correction that `isAnimating` is inert here (no `animated`), so there is no typewriter at all — the jank is re-highlight + re-parse, not a broken animation.
- **E (scroll fight):** *Confirmed* (Problem 4), including the wheel-ancestor detail.

---

## What is working (do not regress)

- **Name accumulation is correct.** `applyToolCall` replaces the name, never concatenates (`lib/live-tools.ts:99-103`), so the historic `create_filecreate_file…` corruption (which produced un-redeemable wrench rows because the doubled name matched no section) cannot recur through `tool_call`. The tests pin it (`lib/__tests__/live-tools.test.ts:30-42`, `hooks/__tests__/use-chat-stream.test.ts:518-526`). **The screenshot's corrupted stack is therefore stale / pre-fix output**, not the current code.
- **Live cards persist through `status`.** `status` does not clear them (`use-chat-stream.ts:461-489`); only each card's own section lands. Correct per the dev-guide "reset" note and the fix comment (`:463-469`).
- **Occurrence-based redemption** handles repeated same-name tools and multi-round repeats (`use-chat-stream.ts:273-307`; tests `:599-705`).
- **Filename is never guessed** until the closing quote arrives (`lib/live-tools.ts:152-179`).
- **`tool_result.display` alignment** to `tools[k]` and inline `toolFileCard` rendering are correct (`lib/tool-calls.ts:149-168`, `lib/tool-timeline.ts:167-196`).
- **Terminal-state and stale-turn isolation** (generation id + abort) are solid (`use-chat-stream.ts:181-199,309-326`; tests "stale turn isolation").
- **Prose stays next to the tool run it introduced** (`lib/tool-timeline.ts`, chat-thread tests `:207-233`).
- **The raw `## Tool:` prose is hidden** and the terminator never leaks (chat-thread tests `:183-205,235-276`).

---

## Cross-cutting recommendation

1. **Make the live file card and the settled file card THE SAME keyed element.** The single highest-leverage change: render the live card in the block slot its settled card will occupy, with a stable identity (e.g. keyed by section order / tool identity), and pass a "no entrance animation" flag on handover. This eliminates the remount, the `animate-in` re-fire, the position hop, and the `autoSettle` remount-induced fold in one move.
2. **Serialize concurrent file tools.** The live UI should show one actively-writing file card; earlier concurrent file cards should collapse. The wire may be concurrent; the *presentation* should not be.
3. **Drop the inner scroll while live; reveal only the last N lines** (fixed height). This removes the dual-scroll fight, the `max-h-36` churn, and the per-fragment Shiki cost in one change. Render the highlighted Streamdown body only when settled.
4. **Coalesce SSE-driven renders** (rAF-throttle `tool_delta`/`tool_call` commits) and stop re-parsing the whole reply per `delta`.

---

## Suggested fix order

1. **P1 — one active live file card** (`components/live-tool-card.tsx`). Smallest change, directly kills "two cards".
2. **P2 — persist the card across handover** (`components/chat-thread.tsx` + `components/tool-file-card.tsx` entrance flag). Kills "sudden" cards.
3. **P3(b/c) — render-last-N-lines + drop live Streamdown + coalesce commits** (`components/tool-file-card.tsx`, `hooks/use-chat-stream.ts`). Kills jank and scroll churn (also fixes P4).
4. **P5 — stop the mid-turn `autoSettle` fold** (`components/tool-file-card.tsx`).
5. **P9 — memoize/parse-gate** the per-`delta` re-parse (`hooks/use-chat-stream.ts`, `components/chat-thread.tsx`).
6. **P6/P7/P8 — low-priority hardening** only if still visible after 1–5.

Each fix should ship with the targeted test described under its "How to verify" (a new `live-tool-card.test.tsx` active-count case, a `chat-thread.test.tsx` handover-position case, and a `tool-file-card.test.tsx` last-N-lines/entrance case are the three highest-value additions).
