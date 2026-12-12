import { describe, expect, it } from "vitest";
import {
  countLines,
  createMetaLabel,
  editDiffText,
  editMetaLabel,
  languageFromFilename,
  readRangeLabel,
  toCodeFence,
  toolDisplayVerb,
} from "@/lib/tool-display";
import type { ToolDisplayCreate, ToolDisplayEdit, ToolDisplayRead } from "@/lib/types";

// lib/tool-display.ts — pure helpers for a structured `display` (docs §5
// "Structured tool results"). These pin the diff body, the caption strings, the
// filename → Shiki language map, and the fence-escaping used for code blocks.

describe("toolDisplayVerb", () => {
  it("maps each action to its past-tense verb", () => {
    expect(toolDisplayVerb("create")).toBe("Created");
    expect(toolDisplayVerb("edit")).toBe("Edited");
    expect(toolDisplayVerb("read")).toBe("Read");
  });
});

describe("countLines", () => {
  it("counts lines without treating a trailing newline as a new line", () => {
    expect(countLines("a\nb\nc")).toBe(3);
    expect(countLines("a\nb\nc\n")).toBe(3);
  });

  it("is 0 for an empty string and 1 for a single line", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("only")).toBe(1);
  });
});

describe("editDiffText", () => {
  it("prefixes removed lines with - and added lines with +", () => {
    expect(editDiffText("a\nb", "a\nc")).toBe("-a\n-b\n+a\n+c");
  });

  it("drops a trailing newline so no empty diff line is emitted", () => {
    expect(editDiffText("old\n", "new\n")).toBe("-old\n+new");
  });

  it("handles an empty side (a pure add or pure remove)", () => {
    expect(editDiffText("", "x")).toBe("+x");
    expect(editDiffText("x", "")).toBe("-x");
    expect(editDiffText("", "")).toBe("");
  });
});

describe("editMetaLabel", () => {
  const base: ToolDisplayEdit = {
    action: "edit",
    filename: "main.py",
    language: "python",
    old_string: "",
    new_string: "",
    replace_all: false,
    start_line: 12,
    occurrences: 1,
    preview: "",
    truncated: false,
  };

  it("reads the start line and replacement count", () => {
    expect(editMetaLabel(base)).toBe("line 12 · 1 replacement");
  });

  it("pluralizes and marks replace-all and truncation", () => {
    expect(editMetaLabel({ ...base, occurrences: 3, replace_all: true })).toBe(
      "line 12 · 3 replacements (all)",
    );
    expect(editMetaLabel({ ...base, truncated: true })).toBe("line 12 · 1 replacement · truncated");
  });
});

describe("createMetaLabel", () => {
  const base: ToolDisplayCreate = {
    action: "create",
    filename: "main.py",
    language: "python",
    content: "",
    chars: 2450,
    lines: 84,
    truncated: false,
  };

  it("reads the line and character counts", () => {
    expect(createMetaLabel(base)).toBe("84 lines · 2450 chars");
  });

  it("notes truncation", () => {
    expect(createMetaLabel({ ...base, truncated: true })).toBe("84 lines · 2450 chars · truncated");
  });
});

describe("readRangeLabel", () => {
  const base: ToolDisplayRead = {
    action: "read",
    filename: "main.py",
    language: "python",
    content: "",
    start_line: 1,
    end_line: 100,
    total_lines: 240,
    truncated: true,
  };

  it("shows the range and the total when the read is partial", () => {
    expect(readRangeLabel(base)).toBe("Lines 1–100 of 240 · truncated");
  });

  it("shows just the range for a whole-file read", () => {
    expect(
      readRangeLabel({ ...base, end_line: 240, total_lines: 240, truncated: false }),
    ).toBe("Lines 1–240");
  });

  it("uses the singular for a one-line file", () => {
    expect(
      readRangeLabel({ ...base, start_line: 1, end_line: 1, total_lines: 1, truncated: false }),
    ).toBe("Line 1");
  });
});

describe("languageFromFilename", () => {
  it("maps common extensions to Shiki language ids", () => {
    expect(languageFromFilename("main.py")).toBe("python");
    expect(languageFromFilename("src/app.tsx")).toBe("tsx");
    expect(languageFromFilename("styles.scss")).toBe("scss");
    expect(languageFromFilename("notes.md")).toBe("markdown");
  });

  it("matches known extensionless filenames", () => {
    expect(languageFromFilename("Dockerfile")).toBe("dockerfile");
    expect(languageFromFilename("Makefile")).toBe("makefile");
  });

  it("defaults unknown or missing names to text", () => {
    expect(languageFromFilename("data.weird")).toBe("text");
    expect(languageFromFilename("README")).toBe("text");
    expect(languageFromFilename(null)).toBe("text");
  });
});

describe("toCodeFence", () => {
  it("wraps content in a fence with the language tag", () => {
    expect(toCodeFence("x = 1\n", "python")).toBe("```python\nx = 1\n\n```");
  });

  it("uses a fence longer than any backtick run in the content", () => {
    const content = "```\ninner\n```";
    const fenced = toCodeFence(content, "text");
    // The opening fence is 4 backticks (longer than the 3 in the content), so
    // the inner fences cannot close the block early.
    expect(fenced.startsWith("````text\n")).toBe(true);
    expect(fenced.endsWith("\n````")).toBe(true);
  });

  it("defaults an empty language to text", () => {
    expect(toCodeFence("x", "")).toBe("```text\nx\n```");
  });
});
