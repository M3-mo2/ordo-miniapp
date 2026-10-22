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
import {
  fileNameFromBody,
  proseFromContent,
  toTimeline,
} from "@/lib/tool-timeline";

// lib/tool-timeline.ts — the pure mapping from an assistant reply's
// `## Tool:` sections to the assistant-ui Tool timeline's props. These tests
// pin the per-tool verb/icon, the one-line chip extraction, ordered steps,
// file stats for modifying tools, and the no-throw fallback.

describe("toTimeline", () => {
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
      const { steps } = toTimeline(`## Tool: ${name}\n\nsome body`);
      expect(steps).toHaveLength(1);
      expect(steps[0].verb).toBe(verb);
      expect(steps[0].icon).toBe(icon);
    }
  });

  it("falls back to the tool name and a wrench for an unknown tool", () => {
    const { steps } = toTimeline("## Tool: frobnicate\n\nopaque result");
    expect(steps).toHaveLength(1);
    expect(steps[0].verb).toBe("frobnicate");
    expect(steps[0].icon).toBe(Wrench);
    expect(steps[0].chip).toBe("opaque result");
  });

  it("does not hit the prototype for a tool named constructor", () => {
    const { steps } = toTimeline("## Tool: constructor\n\nx");
    expect(steps[0].icon).toBe(Wrench);
    expect(steps[0].verb).toBe("constructor");
  });

  it("extracts the filename chip from a read_file contents header", () => {
    const { steps } = toTimeline(
      "## Tool: read_file\n\nContents of 'config.py' (12 lines)\n\n1: x",
    );
    expect(steps[0].chip).toBe("config.py");
  });

  it("extracts the filename chip from an empty-file read", () => {
    const { steps } = toTimeline("## Tool: read_file\n\n'notes.txt' is empty.");
    expect(steps[0].chip).toBe("notes.txt");
  });

  it("extracts the filename chip from a create_file result", () => {
    const { steps } = toTimeline(
      "## Tool: create_file\n\nCreated 'config.py' (698 characters).",
    );
    expect(steps[0].chip).toBe("config.py");
  });

  it("extracts the search query from a web_search result", () => {
    const { steps } = toTimeline(
      '## Tool: web_search\n\nFound 3 results for "assistant ui timeline".',
    );
    expect(steps[0].chip).toBe("assistant ui timeline");
  });

  it("falls back to the first line for a web_search body without a query", () => {
    const { steps } = toTimeline("## Tool: web_search\n\nNo results found.");
    expect(steps[0].chip).toBe("No results found.");
  });

  it("uses the first line as the run-command chip", () => {
    const { steps } = toTimeline(
      "## Tool: run\n\nnpm run test\n\nsome output\nmore output",
    );
    expect(steps[0].chip).toBe("npm run test");
  });

  it("falls back to the first non-empty line for an unknown body", () => {
    const { steps } = toTimeline(
      "## Tool: list_files\n\n\n  src/components  \n\nmore",
    );
    expect(steps[0].chip).toBe("src/components");
  });

  it("never throws and always yields a chip for a malformed or empty body", () => {
    for (const body of ["", "   ", "\n\n", "@@@", "'unterminated"]) {
      const { steps } = toTimeline(`## Tool: run\n\n${body}`);
      expect(() => steps[0].chip).not.toThrow();
      expect(typeof steps[0].chip).toBe("string");
    }
  });

  it("keeps tool steps in order", () => {
    const content =
      "## Tool: read_file\n\nContents of 'a.py' (1 lines)\n\n1: x\n\n" +
      "## Tool: web_search\n\nFound 1 results for \"q\".\n\n" +
      "## Tool: run\n\necho hi";
    const { steps } = toTimeline(content);
    expect(steps.map((step) => step.verb)).toEqual([
      "Read",
      "Searched",
      "Ran",
    ]);
    expect(steps.map((step) => step.chip)).toEqual(["a.py", "q", "echo hi"]);
  });

  it("uses the segment index as a stable id", () => {
    const content =
      "Lead prose.\n\n## Tool: run\n\necho hi\n\n## Tool: run\n\necho bye";
    const { steps } = toTimeline(content);
    // Segment 0 is the markdown lead, so the tools carry ids "1" and "2".
    expect(steps.map((step) => step.id)).toEqual(["1", "2"]);
  });

  it("produces a file stat for each file-modifying tool", () => {
    const content =
      "## Tool: create_file\n\nCreated 'config.py' (10 characters).\n\n" +
      "## Tool: edit_file\n\nEdited 'config.py'.\n\n" +
      "## Tool: write_file\n\nWrote 'notes.txt'.";
    const { stats } = toTimeline(content);
    expect(stats).toEqual([{ file: "config.py" }, { file: "notes.txt" }]);
  });

  it("never invents added/removed line counts", () => {
    const { stats } = toTimeline(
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
    const { stats } = toTimeline(content);
    expect(stats).toEqual([]);
  });

  it("skips a stat when a modifying tool has no recognizable filename", () => {
    const { stats } = toTimeline("## Tool: create_file\n\nsomething opaque");
    expect(stats).toEqual([]);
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

describe("proseFromContent", () => {
  it("joins the markdown segments with a blank line", () => {
    const content =
      "Let me check.\n\n## Tool: web_search\n\nFound 3 results.\n<!-- /tool -->\n\n" +
      "It's done.";
    expect(proseFromContent(content)).toBe("Let me check.\n\nIt's done.");
  });

  it("returns the whole reply when there are no tools", () => {
    expect(proseFromContent("Just **prose**.")).toBe("Just **prose**.");
  });

  it("returns an empty string when the reply is all tools", () => {
    const content = "## Tool: run\n\necho hi\n\n## Tool: run\n\necho bye";
    expect(proseFromContent(content)).toBe("");
  });

  it("returns an empty string for empty content", () => {
    expect(proseFromContent("")).toBe("");
  });
});
