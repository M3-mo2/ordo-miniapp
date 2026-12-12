import { describe, expect, it } from "vitest";
import { TOOL_SECTION_END, alignToolResults, parseToolCalls } from "@/lib/tool-calls";
import type { ToolDisplay } from "@/lib/types";

// lib/tool-calls.ts — the pure splitter for tool sections embedded in an
// assistant reply. These tests pin the contract: verbatim Markdown when there
// is nothing to split, ordered tool segments otherwise, and no throwing on the
// partial content seen mid-stream.
describe("parseToolCalls", () => {
  it("returns the content verbatim as one markdown segment when there are no tool headings", () => {
    const content = "Hello there.\n\nJust some **markdown**.\n";
    expect(parseToolCalls(content)).toEqual([{ type: "markdown", text: content }]);
  });

  it("does not trim a tool-less reply", () => {
    expect(parseToolCalls("  padded  ")).toEqual([
      { type: "markdown", text: "  padded  " },
    ]);
  });

  it("returns an empty array for empty content", () => {
    expect(parseToolCalls("")).toEqual([]);
  });

  it("parses a single tool section (markdown before it)", () => {
    const content =
      "Let me create that file.\n\n" +
      "## Tool: create_file\n\n" +
      "Created 'config.py' (698 characters), saved it in this conversation's workspace and delivered it to the user.\n";

    expect(parseToolCalls(content)).toEqual([
      { type: "markdown", text: "Let me create that file." },
      {
        type: "tool",
        name: "create_file",
        terminated: false,
        body:
          "Created 'config.py' (698 characters), saved it in this conversation's workspace and delivered it to the user.",
      },
    ]);
  });

  it("parses multiple, consecutive tool sections", () => {
    const content =
      "## Tool: create_file\n\n" +
      "Created 'config.py'.\n\n" +
      "## Tool: create_file\n\n" +
      "Created 'requirements.txt'.\n";

    expect(parseToolCalls(content)).toEqual([
      { type: "tool", name: "create_file", terminated: true, body: "Created 'config.py'." },
      { type: "tool", name: "create_file", terminated: false, body: "Created 'requirements.txt'." },
    ]);
  });

  it("keeps markdown before, between, and after tools", () => {
    const content =
      "Intro paragraph.\n\n" +
      "## Tool: web_search\n\n" +
      "Found 3 results.\n\n" +
      "Some commentary between tools.\n\n" +
      "## Tool: run\n\n" +
      "exit code 0\n\n" +
      "All done.";

    // Text that is not another `Tool:` heading belongs to the preceding tool's
    // body, so "Some commentary" and "All done." stay inside the tool bodies.
    expect(parseToolCalls(content)).toEqual([
      { type: "markdown", text: "Intro paragraph." },
      {
        type: "tool",
        name: "web_search",
        terminated: true,
        body: "Found 3 results.\n\nSome commentary between tools.",
      },
      { type: "tool", name: "run", terminated: false, body: "exit code 0\n\nAll done." },
    ]);
  });

  it("allows a tool with an empty body", () => {
    const content = "## Tool: run\n\n## Tool: write_file\n\nWrote it.";

    expect(parseToolCalls(content)).toEqual([
      { type: "tool", name: "run", terminated: true, body: "" },
      { type: "tool", name: "write_file", terminated: false, body: "Wrote it." },
    ]);
  });

  it("tolerates heading levels and surrounding whitespace", () => {
    const content =
      "  ###   Tool:  read_file  \n\n" +
      "line one\nline two\n\n" +
      "#Tool: run\n\n" +
      "  ###### Tool:    web_search   \n";

    expect(parseToolCalls(content)).toEqual([
      { type: "tool", name: "read_file", terminated: true, body: "line one\nline two" },
      { type: "tool", name: "run", terminated: true, body: "" },
      { type: "tool", name: "web_search", terminated: false, body: "" },
    ]);
  });

  it("does not treat a heading missing a tool name as a tool (mid-stream)", () => {
    // While streaming, `## Tool:` may arrive before its name does. It is not a
    // tool heading yet, so the content stays markdown and nothing throws.
    const content = "## Tool:";
    expect(() => parseToolCalls(content)).not.toThrow();
    expect(parseToolCalls(content)).toEqual([
      { type: "markdown", text: "## Tool:" },
    ]);
  });

  it("does not throw on an incomplete trailing heading", () => {
    const content = "Working.\n\n## Tool: creat";
    expect(() => parseToolCalls(content)).not.toThrow();
    expect(parseToolCalls(content)).toEqual([
      { type: "markdown", text: "Working." },
      { type: "tool", name: "creat", terminated: false, body: "" },
    ]);
  });

  it("preserves newlines inside a tool body", () => {
    const content = "## Tool: run\n\nfirst\n\nsecond\nthird\n";
    expect(parseToolCalls(content)).toEqual([
      { type: "tool", name: "run", terminated: false, body: "first\n\nsecond\nthird" },
    ]);
  });

  it("finds a Tool: heading glued to the end of inline prose", () => {
    // Defensive: Ordo emits tool sections on their own line, but if a heading
    // ever arrives directly after inline prose (`"…prose. ## Tool: x"`), the
    // card must still render rather than the heading leaking as literal text.
    const content =
      "Let me check. ## Tool: web_search\n\nFound 3 results.\n\nAll done.";
    expect(parseToolCalls(content)).toEqual([
      { type: "markdown", text: "Let me check." },
      {
        type: "tool",
        name: "web_search",
        terminated: false,
        body: "Found 3 results.\n\nAll done.",
      },
    ]);
  });

  it("still returns a single markdown segment when no Tool: heading exists", () => {
    const content = "Just prose with a mid-sentence ## but no Tool label.";
    expect(parseToolCalls(content)).toEqual([
      { type: "markdown", text: content },
    ]);
  });

  it("ends a tool body at the explicit section terminator", () => {
    // The bug this fixes: prose after a tool result was swallowed into the
    // card because the section had no end delimiter. The terminator closes the
    // body, so the closing prose renders as markdown again.
    const content =
      "Make the file. \n\n" +
      `## Tool: create_file\n\nCreated 'test.txt' (33 characters).\n${TOOL_SECTION_END}\n\n` +
      "It's done, it's with me like this ready.";

    expect(parseToolCalls(content)).toEqual([
      { type: "markdown", text: "Make the file." },
      {
        type: "tool",
        name: "create_file",
        terminated: true,
        body: "Created 'test.txt' (33 characters).",
      },
      { type: "markdown", text: "It's done, it's with me like this ready." },
    ]);
  });

  it("does not leak the terminator into the rendered body", () => {
    const content = `## Tool: run\n\nok\n${TOOL_SECTION_END}`;
    expect(parseToolCalls(content)).toEqual([
      { type: "tool", name: "run", terminated: true, body: "ok" },
    ]);
  });

  it("keeps the legacy behavior when no terminator is present", () => {
    // An older Ordo (no marker): trailing text still belongs to the preceding
    // tool. This is the documented fallback, not the fix.
    const content = "## Tool: run\n\nexit code 0\n\nTrailing text.";
    expect(parseToolCalls(content)).toEqual([
      { type: "tool", name: "run", terminated: false, body: "exit code 0\n\nTrailing text." },
    ]);
  });
});

describe("alignToolResults", () => {
  const display: ToolDisplay = {
    action: "create",
    filename: "a.py",
    language: "python",
    content: "x = 1\n",
    chars: 6,
    lines: 1,
    truncated: false,
  };

  it("maps frames to sections positionally, in order", () => {
    const content =
      "## Tool: create_file\n\nCreated 'a.py'.\n\n" +
      "## Tool: read_file\n\nContents of 'a.py'.";
    expect(
      alignToolResults(content, [
        { name: "create_file", display },
        { name: "read_file" },
      ]),
    ).toEqual([
      { name: "create_file", display },
      { name: "read_file" },
    ]);
  });

  it("returns a name-only entry for a section with no matching frame", () => {
    const content = "## Tool: grep\n\nfound";
    expect(alignToolResults(content, [{ name: "create_file", display }])).toEqual([
      { name: "grep" },
    ]);
  });

  it("matches repeated same-name sections across rounds, one frame each", () => {
    // The wire `i` restarts at 0 each round, so a multi-round reply can carry
    // several frames with the same name; each section rather than each index
    // gets its own.
    const second: ToolDisplay = { ...display, filename: "b.py" };
    const content =
      "## Tool: create_file\n\nCreated 'a.py'.\n\n" +
      "## Tool: create_file\n\nCreated 'b.py'.";
    expect(
      alignToolResults(content, [
        { name: "create_file", display },
        { name: "create_file", display: second },
      ]),
    ).toEqual([
      { name: "create_file", display },
      { name: "create_file", display: second },
    ]);
  });

  it("returns [] for a reply with no tool sections", () => {
    expect(alignToolResults("just prose", [{ name: "create_file", display }])).toEqual([]);
  });
});
