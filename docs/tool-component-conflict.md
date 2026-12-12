# The tool-card vs. generic-row conflict — investigation report

**Scope:** the two vocabularies the chat thread uses to render a tool call — the
**file / tool card** (`ToolFileCard`) and the **generic "Working…" row** +
**`SessionTimeline` "N steps" button** — and how they conflict.
**Method:** read-only trace of the whole turn pipeline with `path:line`
evidence. This is a *new* problem relative to `docs/tool-call-ui-issues.md`
(P1–P9); where it touches those, it is noted.

---

## TL;DR

There are two independent classifiers deciding how a tool call is drawn:

| | decides | lives in |
|---|---|---|
| **Live** (while streaming) | `FILE_TOOL_NAMES = {create_file, edit_file}` (`lib/live-tools.ts:73`) | `lib/live-tools.ts` → `components/live-tool-card.tsx` |
| **Settled** (after `tool_result`) | "does this section carry a `display`?" (`lib/tool-timeline.ts:174-181`) | `lib/tool-timeline.ts` → `components/chat-thread.tsx` |

They **disagree**, so a call can be drawn two different ways over its life and,
in a narrow window, **both ways at once**. The user's suspicion is correct.

---

## 1. The two component types

### A. File / tool card — "file-card vocabulary"

- Component: `components/tool-file-card.tsx` → `ToolFileCard` (`:84`).
- Look: a framed surface — action icon, filename, green `+N` line counter,
  check/chevron/copy, and a code body.
- Rendered live by `components/live-tool-card.tsx` (`:105-117`) and in the
  "active" block slot of `components/chat-thread.tsx` (`:197-217`, `:261-279`).
- Rendered settled from a `toolFileCard` block produced by
  `lib/tool-timeline.ts:179-181`.

### B. Generic row + `SessionTimeline` — "generic vocabulary"

- Live: `components/live-tool-card.tsx:120-137` — bordered rows with
  `data-testid="live-tool-row"` and a present-tense verb from `liveVerb()`
  (`lib/live-tools.ts:112`, e.g. "Working", "Reading", "Searching").
- Settled: `components/session-timeline.tsx` → `SessionTimeline` (`:33`) — the
  collapsible "N steps" button you click to expand, produced from a `tools`
  block (`lib/tool-timeline.ts:184-195`).

The user's description — *"the button where the word working appears and I
click it to see what it's calling"* — is **B**: while a tool runs it is a
generic verb row ("Working…"), and once settled it collapses into the
`SessionTimeline` button.

---

## 2. The render decision matrix (tool × phase)

| Tool | Live (while streaming) | Settled **with** `display` | Settled **without** `display` |
|---|---|---|---|
| `create_file` | **card** | **card** (create) | `SessionTimeline` step **flip** |
| `edit_file` | **card** | **card** (edit diff) | `SessionTimeline` step **flip** |
| `read_file` | generic row "Reading" | **card** (read) **flip** | `SessionTimeline` step |
| `write_file` | generic row "Writing" | — (never a `display`) | `SessionTimeline` step |
| `list_files` | generic row "Listing" | — | `SessionTimeline` step |
| `grep` | generic row "Searching" | — | `SessionTimeline` step |
| `web_search` | generic row "Searching" | — | `SessionTimeline` step |
| unnamed call whose args contain `"filename"` | **card "Writing…"** (may flip) | — | — |

**flip** = the same call is drawn by one vocabulary while live and the other once
settled (a visible component-type change + a remount, since the two live under
different keys/parents).

---

## 3. Conflicts found

### Conflict 1 — The live set and the settled set disagree → every `read_file` and generic tool *flips* type (CONFIRMED, always)

**Symptom.** A `read_file` shows as a bordered **"Reading"** row while it runs,
then becomes a framed **file card** once it settles (with the `FileCode2` read
icon). Any generic tool (grep/list/web_search) shows as a verb row, then flips to
the **`SessionTimeline`** button.

**Root cause.** Two predicates that do not agree:
- Live: `FILE_TOOL_NAMES = new Set(["create_file", "edit_file"])`
  (`lib/live-tools.ts:73`) — so `read_file`/`grep`/… are **never** live cards.
- Settled: `if (display) { push toolFileCard }` (`lib/tool-timeline.ts:179`).
  `read_file` **does** carry a `display` with `action:"read"`
  (`docs/miniapp-api.md:739-744`, `lib/types.ts:164`), so it settles as a card
  (`ACTION_ICON.read = FileCode2`, `components/tool-file-card.tsx:39-43`).

**Trigger.** Every `read_file` and every generic tool, in the normal stream.

**Already pinned as tests (so it is "intended", not a bug in isolation):**
`components/__tests__/live-tool-card.test.tsx:97-104` asserts a live `read_file`
renders `live-tool-row` and **no** card; `components/__tests__/tool-file-card.test.tsx:89-110`
asserts a settled read `display` renders a card. The disagreement is baked in.

### Conflict 2 — Both vocabularies render the same call at once, in the heading→terminator window (CONFIRMED logic)

**Symptom.** The live representation and the settled representation of the *same*
call are on screen together — e.g. a "Reading" row **and** a read card; a verb row
**and** a `SessionTimeline` step.

**Root cause.** The two parsers disagree about *when a section exists*:
- The settled renderer treats a section as existing as soon as its **heading**
  parses: `parseToolCalls` opens a `tool` segment on the heading line, before the
  `<!-- /tool -->` terminator (`lib/tool-calls.ts:112-117`), and
  `toTimelineBlocks` runs over the whole `content` every render
  (`components/chat-thread.tsx:149`).
- The live remover only drops the live call when the **terminator** lands:
  `dropCompletedLiveTools` gates on `content.split(TOOL_SECTION_END).length - 1`
  (`hooks/use-chat-stream.ts:327-330`).

So on any render where `content` holds a heading without its terminator, **both**
exist. The maintainers' own split-frame test feeds heading and terminator as
separate deltas and asserts the live card survives the heading
(`hooks/__tests__/use-chat-stream.test.ts:410-443`) — i.e. the window is real.

**Why it is usually invisible.** The canonical wire shape delivers a whole
section in one `delta` (`docs/miniapp-api.md:636-643`); `commit(...)` and
`dropCompletedLiveTools(...)` then run in the same tick
(`hooks/use-chat-stream.ts:484-491`) and React batches them → one render → no
duplication. It only shows when a section is **split across deltas**.

**The partial guard (the smoking gun).** `components/chat-thread.tsx:167-169`
computes `liveAsBlock` = ("the trailing settled block is a `toolFileCard`" AND
"its `filename` equals the active live tool's `filename`"), and `:202-217`
renders the live card **as** that block. This closes the window for **one** case
only — the single active file tool with a matching display. It does **not** cover:
generic tools (no `toolFileCard` block), `read_file` (never the active file
tool), a file tool with no `display`, or an earlier concurrent file tool
(rendered in `live:rest`). For all of those, both render. The fact that a guard
exists for one case and not its siblings is the strongest evidence the conflict
is known-but-incomplete.

### Conflict 3 — `read_file` specifically (CONFIRMED) — the clearest instance of Conflict 1

- Live: not in `FILE_TOOL_NAMES` (`lib/live-tools.ts:73`) → `isFileCall` false →
  `isFile:false` (`lib/live-tools.ts:229`) → **generic "Reading" row**.
- Settled: carries a read `display` → **file card**.

So a read is a row while running and a card once done — a vocabulary flip **and**
a remount (`live:rest` keyed by `tool.index` vs. the flat list keyed
`file:{ordinal}`; different parent). `docs/tool-display-feature.md` describes the
settled read card but says nothing about the live phase, so the live choice looks
like an oversight of `FILE_TOOL_NAMES` rather than a decision.

### Conflict 4 — `isFileCall` misclassifies an unnamed, `"filename"`-keyed call (CONFIRMED logic; provider-dependent)

**Symptom.** A `read_file` (or any tool whose args start with `"filename"`)
briefly renders as a **"Writing…" file card**, then flips to its real row once the
name resolves.

**Root cause.** `isFileCall(name, args)` returns `true` when
`name === "" && FILENAME_KEY_PRESENT.test(args)` (`lib/live-tools.ts:86-88`,
regex `:70`). The contract says `tool_call.name` may be `""` on the first
fragments (`docs/miniapp-api.md:575`), and `read_file`'s args carry a
`"filename"` key. When the name later arrives, `applyToolCall` sets it
(`lib/live-tools.ts:142`) and `isFileCall` flips to `false` → the card becomes a
generic row.

**Coverage gap.** Tests only exercise the `create_file` variant
(`lib/__tests__/live-tools.test.ts:145-169`) and only a `create_file` late-name
stream (`components/__tests__/live-tool-integration.test.tsx:106-152`). A `read_file`
that flips card→row is untested.

### Conflict 5 — `liveAsBlock` matches by **filename**, not call identity (SUSPECTED, edge)

**Symptom.** After the model creates `a.py` and then edits `a.py` in the same
turn, the settled **create** card disappears while the edit streams — the edit's
live card takes its slot — and the create card returns only when the edit
settles.

**Root cause.** `liveAsBlock` compares only
`activeBlock.display.filename === active.filename`
(`components/chat-thread.tsx:169`), not the call's identity or action. With a
settled `create a.py` block trailing and a live `edit_file a.py`, the live (edit)
card is rendered **instead of** the settled create card (`:202-217`).

**Trigger.** `create_file X` … `edit_file X` in one turn.

### Conflict 6 — `activeFileOrdinal` is fragile, breaking the "same DOM node" guarantee (CONFIRMED fragility)

**Root cause.** `activeFileOrdinal = fileOrdinal + liveFileCount - 1`
(`components/chat-thread.tsx:255-256`) assumes (i) the active tool is the last
file tool to settle, (ii) **every** live file tool settles as a `toolFileCard`
(has a `display`), and (iii) arrival order == settle order. Any break shifts the
key, so the live card and its settled successor get **different** keys →
remount + entrance re-fire + hop — exactly the defect
`components/__tests__/chat-thread.test.tsx:121-173` pins as fixed.

**Triggers.** A file tool that errors (no `display` → settles as a generic step,
under-counting `fileOrdinal` vs. `liveFileCount`); a Conflict-4 misclassification
that later resolves to a non-file name (shrinking `liveFileCount` mid-flight); or
out-of-order settlement.

### Conflict 7 — The live card is spliced after the last *tool* block, not after trailing prose (CONFIRMED; untested)

**Symptom.** The live file card renders **above** the prose introducing it, then
hops down when it settles.

**Root cause.** The insertion point is
`items.findIndex(item => item.key === lastToolKey) + 1`, where `lastToolKey` is the
last **tool** block (`components/chat-thread.tsx:184-187`, `:274-278`). If prose
follows the last tool block, the live card is spliced **before** that prose,
whereas its settled card appears **after** it.

**Trigger.** `prose₁ ## Tool: grep … <!-- /tool --> prose₂` (grep settled) plus a
new live `create_file`: the card lands between the grep timeline and `prose₂`, then
hops below `prose₂` on settle. Only the prose-only case is tested
(`components/__tests__/chat-thread.test.tsx:101-119`).

### Conflict 8 — `dropCompletedLiveTools` can never redeem an unnamed live call (CONFIRMED, edge)

**Root cause.** Redemption matches by `call.name`
(`hooks/use-chat-stream.ts:338-347`). A live call whose name stays `""` never
matches a section name, so it is never removed and lingers until `endTurn` clears
`liveTools` (`hooks/use-chat-stream.ts:363-365`).

**Symptom.** A stray "Working" row (`liveVerb("")`, `lib/live-tools.ts:112`) that
outlives its tool.

---

## 4. What is NOT a conflict (refuted / fine)

- **The active file tool rendered twice** (block slot + `live:rest`). Refuted:
  `LiveToolCard` skips it by reference (`ownsActive && activeTool === tool`,
  `components/live-tool-card.tsx:91,107`), and `active` is a member of the same
  `liveTools` array passed to both.
- **Round / `i` scoping duplicating cards.** Refuted: `scopedIndex =
  liveRoundRef.current*1000 + i` (`hooks/use-chat-stream.ts:301`), advanced on
  `status` (`:518`); pinned in `hooks/__tests__/use-chat-stream.test.ts:646-797`.
- **`toTimelineBlocks` producing both a card and a step for one section.**
  Refuted: it is if/else (`lib/tool-timeline.ts:179-195`).
- **Name doubling (`create_filecreate_file`) breaking redemption.** Refuted:
  `applyToolCall` replaces the name (`lib/live-tools.ts:142`).
- **`status` clearing live cards.** Refuted: `status` preserves them
  (`hooks/use-chat-stream.ts:505-533`).
- **Blank frame at handover.** Refuted: `commit` + `dropCompletedLiveTools` batch
  into one render (`hooks/use-chat-stream.ts:484-491`).

> Note on the old report: `docs/tool-call-ui-issues.md` **refuted** a
> "duplication / blank flash at handover" hypothesis (`:233`). Conflict 2 shows
> that refutation only holds when the highlight-to-terminator arrives in one
> `delta`; the terminator-gating fix for **P6** reintroduced a window the
> refutation assumed away.

---

## 5. Suggested fix directions (no code)

1. **One classifier, not two** (fixes Conflicts 1, 3, 4). Drive both phases from
   the same notion ("tools that produce a `display`": `create_file`,
   `edit_file`, `read_file`, …). Add `read_file` to the live file-card set, or
   derive `FILE_TOOL_NAMES` from the display-capable set. A read then stays a
   card for its whole life.
2. **Close the heading→terminator window for *every* tool** (fixes Conflict 2).
   Gate the newest section in `toTimelineBlocks` on the terminator — mirroring
   `dropCompletedLiveTools` — or generalize `liveAsBlock` beyond the trailing
   `toolFileCard`.
3. **Match by call identity, not filename** (fixes Conflict 5). Compare the live
   call's round-scoped index/occurrence to the section's index.
4. **Make the live-card ordinal robust** (fixes Conflict 6). Key the live card by
   the scoped wire index (or the section identity) rather than
   `settledFileCount + liveFileCount − 1`.
5. **Insert the live card where its settled section will land** (fixes Conflict
   7): after the trailing prose, not after the last tool block.
6. **Redeem unnamed live calls** (fixes Conflict 8): key `redeemed`/
   `dropCompletedLiveTools` by scoped index as well as name.

---

## 6. Open questions

1. **Does production Ordo ever split a `## Tool:` section across two `delta`
   frames?** The contract says one `delta` per result
   (`docs/miniapp-api.md:636-643`) — which would make Conflict 2 a zero-width,
   batched, invisible window — yet the maintainers test the split shape and
   `liveAsBlock` exists for it. Observing one live turn with a large `read_file`
   decides whether Conflict 2 is High or Low.
2. **Does any provider emit `tool_call` with a persistently empty `name`** for
   non-create/edit tools? Decides whether Conflicts 4/8 are real or defensive.
3. **Is the `read_file` row→card flip intended?** The display-feature doc
   describes only the settled card.
4. **Do `write_file` / other file-modifying tools ever carry a `display`?**
   `FILE_MODIFYING` (`lib/tool-timeline.ts:58`) and the docs disagree; today
   `write_file` is generic on both sides.

---

## 7. Files referenced

`components/chat-thread.tsx`, `components/live-tool-card.tsx`,
`components/session-timeline.tsx`, `components/tool-file-card.tsx`,
`hooks/use-chat-stream.ts`, `lib/live-tools.ts`, `lib/tool-calls.ts`,
`lib/tool-timeline.ts`, `lib/types.ts`, `lib/sse.ts`,
`docs/miniapp-api.md`, `docs/tool-display-feature.md`,
`docs/tool-call-ui-issues.md`, plus the tests under
`components/__tests__/`, `hooks/__tests__/`, `lib/__tests__/`.
