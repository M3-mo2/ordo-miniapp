import { describe, expect, it } from "vitest";
import {
  Eye,
  FilePen,
  FilePlus2,
  FolderTree,
  PenLine,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { fileNameFromBody, toTimelineBlocks } from "@/lib/tool-timeline";
import type { TimelineBlock } from "@/lib/tool-timeline";
import type { ToolResult } from "@/lib/types";

// lib/tool-timeline.ts — the pure, in-order mapping from an assistant reply's
// `## Tool:` sections to the thread's blocks. These tests pin the per-tool
// verb/icon, the one-line chip extraction, the ordering (prose stays next to
// the step it introduced), file stats for modifying tools, the structured
// `display` mapping (docs §4/§5), and the no-throw fallback.

/** Every tool block for a reply, in order. */
function toolBlocks(content: string, tools?: ToolResult[]) {
  return toTimelineBlocks(content, tools).filter(
    (block): block is Extract<TimelineBlock, { type: "tools" }> =>
      block.type === "tools",
  );
}

/** The single tool block, or a thrown error when there is not one. */
function onlyToolBlock(content: string) {
  const blocks = toolBlocks(content);
  expect(blocks).toHaveLength(1);
  return blocks[0];
}

/** The single tool block's steps, or a thrown error when there is not one. */
function onlySteps(content: string) {
  return onlyToolBlock(content).steps;
}

describe("toTimelineBlocks", () => {
  it("maps each known tool to its verb and icon", () => {
    const cases: Array<[string, string, unknown]> = [
      ["read_file", "Read", Eye],
      ["create_file", "Created", FilePlus2],
      ["edit_file", "Edited", PenLine],
      ["write_file", "Wrote", FilePen],
      ["list_files", "Listed", FolderTree],
      ["grep", "Searched", Search],
      ["web_search", "Searched", Search],
      ["run", "Ran", Terminal],
      ["bash", "Ran", Terminal],
      ["shell", "Ran", Terminal],
    ];

    for (const [name, verb, icon] of cases) {
      const steps = onlySteps(`## Tool: ${name}\n\nsome body`);
      expect(steps).toHaveLength(1);
      expect(steps[0].verb).toBe(verb);
      expect(steps[0].icon).toBe(icon);
    }
  });

  it("falls back to the tool name and a wrench for an unknown tool", () => {
    const steps = onlySteps("## Tool: frobnicate\n\nopaque result");
    expect(steps[0].verb).toBe("frobnicate");
    expect(steps[0].icon).toBe(Wrench);
    expect(steps[0].chip).toBe("opaque result");
  });

  it("does not hit the prototype for a tool named constructor", () => {
    const steps = onlySteps("## Tool: constructor\n\nx");
    expect(steps[0].icon).toBe(Wrench);
    expect(steps[0].verb).toBe("constructor");
  });

  it("extracts the filename chip from a read_file contents header", () => {
    const steps = onlySteps(
      "## Tool: read_file\n\nContents of 'config.py' (12 lines)\n\n1: x",
    );
    expect(steps[0].chip).toBe("config.py");
  });

  it("extracts the filename chip from an empty-file read", () => {
    const steps = onlySteps("## Tool: read_file\n\n'notes.txt' is empty.");
    expect(steps[0].chip).toBe("notes.txt");
  });

  it("extracts the filename chip from a create_file result", () => {
    const steps = onlySteps(
      "## Tool: create_file\n\nCreated 'config.py' (698 characters).",
    );
    expect(steps[0].chip).toBe("config.py");
  });

  it("extracts the search query from a web_search result", () => {
    const steps = onlySteps(
      '## Tool: web_search\n\nFound 3 results for "assistant ui timeline".',
    );
    expect(steps[0].chip).toBe("assistant ui timeline");
  });

  it("falls back to the first line for a web_search body without a query", () => {
    const steps = onlySteps("## Tool: web_search\n\nNo results found.");
    expect(steps[0].chip).toBe("No results found.");
  });

  it("uses the first line as the run-command chip", () => {
    const steps = onlySteps("## Tool: run\n\nnpm run test\n\nsome output");
    expect(steps[0].chip).toBe("npm run test");
  });

  it("falls back to the first non-empty line for an unknown body", () => {
    const steps = onlySteps("## Tool: list_files\n\n\n  src/components  \n\nmore");
    expect(steps[0].chip).toBe("src/components");
  });

  it("never throws and always yields a chip for a malformed or empty body", () => {
    for (const body of ["", "   ", "\n\n", "@@@", "'unterminated"]) {
      const steps = onlySteps(`## Tool: run\n\n${body}`);
      expect(() => steps[0].chip).not.toThrow();
      expect(typeof steps[0].chip).toBe("string");
    }
  });

  it("keeps consecutive tool steps in order in one block", () => {
    const content =
      "## Tool: read_file\n\nContents of 'a.py' (1 lines)\n\n1: x\n\n" +
      '## Tool: web_search\n\nFound 1 results for "q".\n\n' +
      "## Tool: run\n\necho hi";
    const steps = onlySteps(content);
    expect(steps.map((step) => step.verb)).toEqual(["Read", "Searched", "Ran"]);
    expect(steps.map((step) => step.chip)).toEqual(["a.py", "q", "echo hi"]);
  });

  it("uses the segment index as a stable id", () => {
    const content =
      "Lead prose.\n\n## Tool: run\n\necho hi\n\n## Tool: run\n\necho bye";
    // A lead prose segment precedes the tool run, so the tools carry ids "1"
    // and "2" — the index of their segment in the reply, not their step order.
    const tools = toolBlocks(content);
    expect(tools[0].steps.map((step) => step.id)).toEqual(["1", "2"]);
  });

  it("keeps prose next to the tool run it introduced", () => {
    // The reported bug: the model narrates before each tool. The prose must
    // stay in place, not be hoisted above every step.
    const content =
      "Now the keyboards, states, and filters:\n\n" +
      "## Tool: create_file\n\nCreated 'keyboards.py' (10 characters).\n" +
      "<!-- /tool -->\n\n" +
      "Now the user-facing handlers:\n\n" +
      "## Tool: create_file\n\nCreated 'handlers_user.py' (12 characters).\n" +
      "<!-- /tool -->";

    const blocks = toTimelineBlocks(content);
    expect(blocks.map((block) => block.type)).toEqual([
      "prose",
      "tools",
      "prose",
      "tools",
    ]);
    expect(blocks[0]).toEqual({
      type: "prose",
      text: "Now the keyboards, states, and filters:",
    });
    expect(blocks[2]).toEqual({
      type: "prose",
      text: "Now the user-facing handlers:",
    });
  });

  it("merges consecutive tool sections into one block", () => {
    const content =
      "## Tool: create_file\n\nCreated 'a.py' (1 characters).\n\n" +
      "## Tool: create_file\n\nCreated 'b.py' (2 characters).";
    const blocks = toTimelineBlocks(content);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("tools");
  });

  it("returns prose-only blocks when there are no tools", () => {
    expect(toTimelineBlocks("Just **prose**.")).toEqual([
      { type: "prose", text: "Just **prose**." },
    ]);
  });

  it("returns an empty array for empty content", () => {
    expect(toTimelineBlocks("")).toEqual([]);
  });

  it("drops whitespace-only prose around tool runs", () => {
    const content =
      "\n\n## Tool: run\n\necho hi\n<!-- /tool -->\n\n   \n";
    const blocks = toTimelineBlocks(content);
    expect(blocks.map((block) => block.type)).toEqual(["tools"]);
  });

  it("produces a file stat for each file-modifying tool", () => {
    const content =
      "## Tool: create_file\n\nCreated 'config.py' (10 characters).\n\n" +
      "## Tool: edit_file\n\nEdited 'config.py'.\n\n" +
      "## Tool: write_file\n\nWrote 'notes.txt'.";
    const { stats } = onlyToolBlock(content);
    expect(stats).toEqual([{ file: "config.py" }, { file: "notes.txt" }]);
  });

  it("never invents added/removed line counts", () => {
    const { stats } = onlyToolBlock(
      "## Tool: create_file\n\nCreated 'config.py' (698 characters).",
    );
    expect(stats).toEqual([{ file: "config.py" }]);
    expect(stats[0]).not.toHaveProperty("added");
    expect(stats[0]).not.toHaveProperty("removed");
  });

  it("produces no stats for read-only tools", () => {
    const content =
      "## Tool: read_file\n\nContents of 'a.py' (1 lines)\n\n1: x\n\n" +
      "## Tool: run\n\necho hi";
    expect(onlyToolBlock(content).stats).toEqual([]);
  });

  it("skips a stat when a modifying tool has no recognizable filename", () => {
    expect(
      onlyToolBlock("## Tool: create_file\n\nsomething opaque").stats,
    ).toEqual([]);
  });

  it("emits a standalone file card (not a step) for a section with a display", () => {
    // docs §4 "Structured tool results": a section with a structured display
    // becomes its own card, never folded into the "N steps" timeline.
    const content =
      "Lead.\n\n" +
      "## Tool: create_file\n\nCreated 'a.py'.\n\n" +
      "## Tool: web_search\n\nFound 1 results for \"q\".";
    const createDisplay = {
      action: "create" as const,
      filename: "a.py",
      language: "python",
      content: "x = 1\n",
      chars: 6,
      lines: 1,
      truncated: false,
    };

    const blocks = toTimelineBlocks(content, [
      { name: "create_file", display: createDisplay },
      { name: "web_search" },
    ]);

    expect(blocks.map((block) => block.type)).toEqual([
      "prose",
      "toolFileCard",
      "tools",
    ]);
    const card = blocks[1];
    expect(card).toEqual({
      type: "toolFileCard",
      name: "create_file",
      display: createDisplay,
    });
    // The generic search section is still its own one-step timeline.
    expect(toolBlocks(content, [
      { name: "create_file", display: createDisplay },
      { name: "web_search" },
    ])).toHaveLength(1);
  });

  it("keeps a display section out of a neighboring run of generic steps", () => {
    const content =
      "## Tool: grep\n\nfound it\n\n" +
      "## Tool: create_file\n\nCreated 'a.py'.\n\n" +
      "## Tool: grep\n\nfound more";
    const blocks = toTimelineBlocks(content, [
      { name: "grep" },
      { name: "create_file", display: { action: "create", filename: "a.py", language: "python", content: "x", chars: 1, lines: 1, truncated: false } },
      { name: "grep" },
    ]);
    // Two separate generic timelines, split by the standalone card between them.
    expect(blocks.map((block) => block.type)).toEqual([
      "tools",
      "toolFileCard",
      "tools",
    ]);
  });

  it("holds back an unterminated trailing section while streaming", () => {
    // docs tool-component-conflict.md §3/Conflict 2: a section whose heading has
    // parsed but whose `<!-- /tool -->` terminator has not yet arrived must not
    // render as settled while its own live card is still up — that showed the
    // same call twice. The trailing unterminated section is held back.
    const headingOnly =
      "Let me search.\n\n## Tool: web_search\n\nFound 3 results for \"q\".";
    expect(
      toTimelineBlocks(headingOnly, undefined, { streaming: true }).map((b) => b.type),
    ).toEqual(["prose"]);
    // The leading prose still renders; only the unfinished tool is withheld.
    expect(toTimelineBlocks(headingOnly, undefined, { streaming: true })[0]).toEqual({
      type: "prose",
      text: "Let me search.",
    });

    // Once the terminator lands, the section renders in the same slot.
    const terminated = `${headingOnly}\n<!-- /tool -->`;
    const blocks = toTimelineBlocks(terminated, undefined, { streaming: true });
    expect(blocks.map((b) => b.type)).toEqual(["prose", "tools"]);
  });

  it("still renders every section when not streaming (history)", () => {
    const content = "## Tool: web_search\n\nFound 3 results for \"q\".";
    const blocks = toTimelineBlocks(content, undefined, { streaming: false });
    expect(blocks.map((b) => b.type)).toEqual(["tools"]);
  });

  it("does not hold back an earlier section that a later heading closed", () => {
    // A new heading implies the previous section's terminator already arrived on
    // the wire, so only the FINAL unterminated section is withheld.
    const content =
      "## Tool: create_file\n\nCreated 'a.py'.\n\n" +
      "## Tool: read_file\n\nContents of 'a.py'.";
    const blocks = toTimelineBlocks(content, undefined, { streaming: true });
    // The create is settled (a later heading closed it); the trailing read is
    // withheld.
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("tools");
    expect((blocks[0] as Extract<TimelineBlock, { type: "tools" }>).steps[0].verb).toBe(
      "Created",
    );
  });
});

describe("fileNameFromBody", () => {
  it("keeps an apostrophe inside the filename", () => {
    expect(fileNameFromBody("Contents of 'it's.txt' (3 lines)")).toBe(
      "it's.txt",
    );
  });

  it("returns null when the first line has no quoted token", () => {
    expect(fileNameFromBody("some opaque result")).toBeNull();
    expect(fileNameFromBody("")).toBeNull();
  });

  it("takes the first quoted token in the line", () => {
    expect(fileNameFromBody("Error: 'x' does not exist.")).toBe("x");
  });
});
