import { describe, expect, it } from "vitest";
import {
  TOOL_SECTION_END,
  groupReadCalls,
  parseToolCalls,
  readFileName,
} from "@/lib/tool-calls";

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
      { type: "tool", name: "create_file", body: "Created 'config.py'." },
      { type: "tool", name: "create_file", body: "Created 'requirements.txt'." },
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
        body: "Found 3 results.\n\nSome commentary between tools.",
      },
      { type: "tool", name: "run", body: "exit code 0\n\nAll done." },
    ]);
  });

  it("allows a tool with an empty body", () => {
    const content = "## Tool: run\n\n## Tool: write_file\n\nWrote it.";

    expect(parseToolCalls(content)).toEqual([
      { type: "tool", name: "run", body: "" },
      { type: "tool", name: "write_file", body: "Wrote it." },
    ]);
  });

  it("tolerates heading levels and surrounding whitespace", () => {
    const content =
      "  ###   Tool:  read_file  \n\n" +
      "line one\nline two\n\n" +
      "#Tool: run\n\n" +
      "  ###### Tool:    web_search   \n";

    expect(parseToolCalls(content)).toEqual([
      { type: "tool", name: "read_file", body: "line one\nline two" },
      { type: "tool", name: "run", body: "" },
      { type: "tool", name: "web_search", body: "" },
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
      { type: "tool", name: "creat", body: "" },
    ]);
  });

  it("preserves newlines inside a tool body", () => {
    const content = "## Tool: run\n\nfirst\n\nsecond\nthird\n";
    expect(parseToolCalls(content)).toEqual([
      { type: "tool", name: "run", body: "first\n\nsecond\nthird" },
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
        body: "Created 'test.txt' (33 characters).",
      },
      { type: "markdown", text: "It's done, it's with me like this ready." },
    ]);
  });

  it("does not leak the terminator into the rendered body", () => {
    const content = `## Tool: run\n\nok\n${TOOL_SECTION_END}`;
    expect(parseToolCalls(content)).toEqual([
      { type: "tool", name: "run", body: "ok" },
    ]);
  });

  it("keeps the legacy behavior when no terminator is present", () => {
    // An older Ordo (no marker): trailing text still belongs to the preceding
    // tool. This is the documented fallback, not the fix.
    const content = "## Tool: run\n\nexit code 0\n\nTrailing text.";
    expect(parseToolCalls(content)).toEqual([
      { type: "tool", name: "run", body: "exit code 0\n\nTrailing text." },
    ]);
  });
});

describe("readFileName", () => {
  it("reads the filename from a contents header", () => {
    expect(readFileName("Contents of 'config.py' (12 lines)\n\n1: x")).toBe(
      "config.py",
    );
  });

  it("reads the filename from an empty-file result", () => {
    expect(readFileName("'notes.txt' is empty.")).toBe("notes.txt");
  });

  it("keeps an apostrophe inside the filename", () => {
    expect(readFileName("Contents of 'it's.txt' (3 lines)")).toBe("it's.txt");
  });

  it("returns null for an unrecognized body", () => {
    expect(readFileName("Error: 'x' does not exist.")).toBeNull();
  });
});

describe("groupReadCalls", () => {
  const read = (name: string, body: string) =>
    ({ type: "tool", name, body }) as const;

  it("merges consecutive read_file sections into one read block", () => {
    const segments = [
      { type: "markdown", text: "Let me look." } as const,
      read("read_file", "Contents of 'a.py' (2 lines)\n\n1: x\n2: y"),
      read("read_file", "Contents of 'b.py' (1 lines)\n\n1: z"),
    ];

    expect(groupReadCalls(segments)).toEqual([
      { type: "markdown", text: "Let me look." },
      {
        type: "read",
        files: [
          { fileName: "a.py", content: "1: x\n2: y" },
          { fileName: "b.py", content: "1: z" },
        ],
      },
    ]);
  });

  it("starts a new read group after an intervening tool", () => {
    const segments = [
      read("read_file", "Contents of 'a.py' (1 lines)\n\n1: x"),
      read("web_search", "Found 3 results."),
      read("read_file", "Contents of 'b.py' (1 lines)\n\n1: z"),
    ];

    expect(groupReadCalls(segments)).toEqual([
      { type: "read", files: [{ fileName: "a.py", content: "1: x" }] },
      { type: "tool", name: "web_search", body: "Found 3 results." },
      { type: "read", files: [{ fileName: "b.py", content: "1: z" }] },
    ]);
  });

  it("keeps an unrecognized read body verbatim with a null filename", () => {
    const segments = [read("read_file", "some opaque result")];
    expect(groupReadCalls(segments)).toEqual([
      { type: "read", files: [{ fileName: null, content: "some opaque result" }] },
    ]);
  });

  it("leaves non-read tool runs untouched", () => {
    const segments = [read("create_file", "Created 'x'.")];
    expect(groupReadCalls(segments)).toEqual([
      { type: "tool", name: "create_file", body: "Created 'x'." },
    ]);
  });
});
