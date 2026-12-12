import { describe, expect, it } from "vitest";
import {
  applyToolCall,
  applyToolDelta,
  dropSettledLiveTools,
  filenameFromPartialArgs,
  isFileCall,
  liveVerb,
  toLiveTools,
  type LiveToolCall,
} from "@/lib/live-tools";
import { toTimelineBlocks } from "@/lib/tool-timeline";

// docs/miniapp-api.md §5 "Live tool calls": `tool_call` frames carry a raw
// fragment `a` of a tool call's JSON arguments that the client concatenates per
// index, and `tool_delta` frames carry the already-decoded code. This module is
// the pure accumulator; these tests pin its contract: fragments concatenate per
// index, decoded code accumulates per index, the name is the wire's
// already-accumulated identity (latest non-empty wins, never concatenated), and
// the filename is only shown once its value is complete (never truncated or
// guessed).

/** Four file-writing calls, matching the reported "creating files" turn. */
const FILES = ["README.md", "requirements.txt", "main.py", "test_app.py"];

/** Splits a string into three non-empty-ish fragments (arrival chunks). */
function fragments(text: string): string[] {
  const a = Math.max(1, Math.floor(text.length / 3));
  const b = Math.max(a + 1, Math.floor((2 * text.length) / 3));
  return [text.slice(0, a), text.slice(a, b), text.slice(b)];
}

/** One complete `## Tool: create_file` section for a file. */
function sectionFor(file: string): string {
  return `\n\n## Tool: create_file\n\nCreated '${file}' (1 characters).\n<!-- /tool -->\n\n`;
}

describe("applyToolCall", () => {
  it("appends a new call and concatenates later argument fragments by index", () => {
    let calls: LiveToolCall[] = [];
    calls = applyToolCall(calls, 0, "create_file", '{"file');
    calls = applyToolCall(calls, 0, "", 'name":"m');
    calls = applyToolCall(calls, 0, "", 'ain.py","content":"x"}');

    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe("create_file");
    expect(calls[0].args).toBe('{"filename":"main.py","content":"x"}');
  });

  it("keeps the name first-wins when the wire repeats it on every fragment", () => {
    // The wire sends the server's already-accumulated name on EVERY fragment,
    // not a piece of it: concatenating would yield "create_filecreate_file…".
    const args = '{"filename":"README.md","content":"hello"}';
    let calls: LiveToolCall[] = [];
    for (const fragment of fragments(args)) {
      calls = applyToolCall(calls, 0, "create_file", fragment);
    }

    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe("create_file");
    expect(calls[0].args).toBe(args);
  });

  it("adopts a name that only arrives after an empty first fragment", () => {
    let calls: LiveToolCall[] = [];
    calls = applyToolCall(calls, 0, "", '{"filename":');
    calls = applyToolCall(calls, 0, "create_file", '"main.py"');
    calls = applyToolCall(calls, 0, "", ',"content":"x"}');

    expect(calls[0].name).toBe("create_file");
    expect(calls[0].args).toBe('{"filename":"main.py","content":"x"}');
  });

  it("keeps the latest accumulated name, never concatenating it", () => {
    // The server sends `name` as the full function name so far on *every*
    // frame (docs §5). Appending it repeated the name into
    // `create_filecreate_file…`; the latest non-empty value must win, and an
    // empty name must not clobber a known one.
    let calls: LiveToolCall[] = [];
    calls = applyToolCall(calls, 0, "create_file", "a");
    calls = applyToolCall(calls, 0, "create_file", "b");
    calls = applyToolCall(calls, 0, "", "c");

    expect(calls[0].name).toBe("create_file");
    expect(calls[0].args).toBe("abc");
  });

  it("keeps multiple calls separate and never mutates the input", () => {
    const base = applyToolCall([], 1, "grep", '{"q":"a"}');
    const next = applyToolCall(base, 0, "read_file", '{"filename":"a.py"}');

    expect(base).toHaveLength(1);
    // Insertion (arrival) order is preserved; the new call is appended.
    expect(next.map((c) => c.index)).toEqual([1, 0]);
    expect(next[1].name).toBe("read_file");
  });

  it("preserves decoded code when a later tool_call fragment lands", () => {
    // A tool_delta first (name authoritative), then tool_call fragments whose
    // accumulated name agrees.
    let calls = applyToolDelta([], 0, "create_file", "def f():\n");
    calls = applyToolCall(calls, 0, "create_file", '{"filename":"m');
    calls = applyToolCall(calls, 0, "create_file", 'ain.py","content":"x"}');

    expect(calls[0].code).toBe("def f():\n");
    expect(calls[0].name).toBe("create_file");
    expect(calls[0].args).toBe('{"filename":"main.py","content":"x"}');
  });
});

describe("applyToolDelta", () => {
  it("concatenates decoded text per index without JSON parsing", () => {
    let calls = applyToolDelta([], 0, "create_file", "def add(a, b):\n");
    calls = applyToolDelta(calls, 0, "create_file", "    return a + b\n");

    expect(calls).toHaveLength(1);
    expect(calls[0].code).toBe("def add(a, b):\n    return a + b\n");
    expect(calls[0].name).toBe("create_file");
  });

  it("creates a card when no tool_call has arrived yet", () => {
    // The earliest tool_delta for a create_file arrives before the tool_call
    // that carries the name; the card is created with the name the delta
    // carries, so the code is never dropped.
    let calls = applyToolDelta([], 0, "create_file", "x = 1\n");
    expect(calls[0].name).toBe("create_file");
    expect(calls[0].code).toBe("x = 1\n");

    // The later tool_call fragments carry the same accumulated name, so it is
    // kept and the code is preserved.
    calls = applyToolCall(calls, 0, "create_file", '{"filename":"a.py"');
    calls = applyToolCall(calls, 0, "create_file", ',"content":"y"}');
    expect(calls[0].name).toBe("create_file");
    expect(calls[0].code).toBe("x = 1\n");
    expect(calls[0].args).toBe('{"filename":"a.py","content":"y"}');
  });

  it("never mutates the input", () => {
    const base = applyToolDelta([], 0, "create_file", "a");
    const next = applyToolDelta(base, 0, "create_file", "b");
    expect(base[0].code).toBe("a");
    expect(next[0].code).toBe("ab");
  });
});

describe("filenameFromPartialArgs", () => {
  it("returns null until the filename value is complete", () => {
    expect(filenameFromPartialArgs("")).toBeNull();
    expect(filenameFromPartialArgs('{"filename"')).toBeNull();
    expect(filenameFromPartialArgs('{"filename":"')).toBeNull();
    expect(filenameFromPartialArgs('{"filename":"main')).toBeNull();
    expect(filenameFromPartialArgs('{"filename":"main.py')).toBeNull();
  });

  it("returns the filename once its closing quote arrives", () => {
    expect(filenameFromPartialArgs('{"filename":"main.py')).toBeNull();
    expect(filenameFromPartialArgs('{"filename":"main.py",')).toBe("main.py");
    expect(filenameFromPartialArgs('{"filename":"main.py","content":"x')).toBe("main.py");
  });

  it("decodes JSON escapes in the filename", () => {
    expect(filenameFromPartialArgs('{"filename":"a\\"b.txt"')).toBe('a"b.txt');
    expect(filenameFromPartialArgs('{"filename":"caf\\u00e9"}')).toBe("café");
  });

  it("returns null while an escape is incomplete", () => {
    expect(filenameFromPartialArgs('{"filename":"a\\')).toBeNull();
  });

  it("returns null when there is no filename key", () => {
    expect(filenameFromPartialArgs('{"query":"main.py"}')).toBeNull();
  });
});

describe("toLiveTools", () => {
  it("derives name, filename and live code for each accumulated call", () => {
    const calls: LiveToolCall[] = [
      { index: 0, name: "create_file", args: '{"filename":"main.py"', code: "x=1", seeded: false },
      { index: 1, name: "grep", args: '{"query":"x"', code: "", seeded: false },
    ];

    expect(toLiveTools(calls)).toEqual([
      { index: 0, name: "create_file", filename: "main.py", code: "x=1", isFile: true, action: "create" },
      { index: 1, name: "grep", filename: null, code: "", isFile: false, action: undefined },
    ]);
  });

  it("marks an unnamed call as a file tool once its args carry a filename key", () => {
    // The wire streams a file tool's arguments with `filename` first, but the
    // function name can arrive late (or as `""` on the earliest fragments). The
    // card must appear from that first fragment, not only once the name resolves.
    const calls: LiveToolCall[] = [
      { index: 0, name: "", args: '{"file', code: "", seeded: false },
      { index: 1, name: "", args: '{"filename":', code: "", seeded: false },
    ];

    expect(toLiveTools(calls)).toEqual([
      { index: 0, name: "", filename: null, code: "", isFile: false, action: undefined },
      { index: 1, name: "", filename: null, code: "", isFile: true, action: undefined },
    ]);
  });

  it("classifies read_file as a file card with the read action", () => {
    // The SINGLE classifier: `read_file` carries a structured `display` (read),
    // so it is a file card in both phases — not a generic "Reading" row that
    // flips to a card once settled (docs tool-component-conflict.md Conflict 1).
    const calls: LiveToolCall[] = [
      { index: 0, name: "read_file", args: '{"filename":"main.py"', code: "", seeded: false },
    ];

    expect(toLiveTools(calls)).toEqual([
      { index: 0, name: "read_file", filename: "main.py", code: "", isFile: true, action: "read" },
    ]);
  });
});

describe("isFileCall", () => {
  it("is true for known file tools and filename-keyed unnamed calls", () => {
    expect(isFileCall("create_file", "")).toBe(true);
    expect(isFileCall("edit_file", "")).toBe(true);
    expect(isFileCall("read_file", "")).toBe(true);
    expect(isFileCall("", '{"filename":"main.py"')).toBe(true);
    expect(isFileCall("", '{"file')).toBe(false);
    expect(isFileCall("", "")).toBe(false);
    expect(isFileCall("grep", '{"query":"x"')).toBe(false);
    expect(isFileCall("write_file", '{"filename":"x.py"')).toBe(false);
  });
});

describe("liveVerb", () => {
  it("maps known tools to a present-tense verb and falls back sensibly", () => {
    expect(liveVerb("create_file")).toBe("Creating");
    expect(liveVerb("edit_file")).toBe("Editing");
    expect(liveVerb("unknown_tool")).toBe("unknown_tool");
    expect(liveVerb("")).toBe("Working");
  });
});

describe("dropSettledLiveTools", () => {
  /** Accumulates one round's four file-writing calls from streamed fragments. */
  function fourLiveCalls(): LiveToolCall[] {
    let calls: LiveToolCall[] = [];
    FILES.forEach((file, index) => {
      const args = JSON.stringify({ filename: file, content: "x".repeat(40) });
      for (const fragment of fragments(args)) {
        calls = applyToolCall(calls, index, "create_file", fragment);
      }
    });
    return calls;
  }

  it("settles four same-name calls one at a time by filename identity", () => {
    let calls = fourLiveCalls();
    expect(toLiveTools(calls).map((tool) => tool.filename)).toEqual(FILES);

    let content = "";
    for (const file of FILES) {
      content += sectionFor(file);
      calls = dropSettledLiveTools(calls, content);
      // Only the file whose section just arrived is removed; the rest remain
      // in flight (matching by name alone would drop all four at the first).
      expect(toLiveTools(calls).map((tool) => tool.filename)).toEqual(
        FILES.slice(FILES.indexOf(file) + 1),
      );
    }

    expect(calls).toEqual([]);
  });

  it("leaves the rendered timeline with each file exactly once", () => {
    let calls = fourLiveCalls();
    const content = FILES.map(sectionFor).join("");
    calls = dropSettledLiveTools(calls, content);

    // The live card is gone…
    expect(toLiveTools(calls)).toEqual([]);
    // …and the rows the thread renders are the four settled steps, once each.
    const rows = toTimelineBlocks(content)
      .filter((block) => block.type === "tools")
      .flatMap((block) => block.steps);
    expect(rows).toHaveLength(FILES.length);
    expect(rows.map((row) => row.verb)).toEqual(FILES.map(() => "Created"));
    expect(rows.map((row) => row.chip)).toEqual(FILES);
  });

  it("keeps a live grep card only until its settled section arrives", () => {
    const calls = applyToolCall([], 0, "grep", '{"query":"needle"}');
    expect(dropSettledLiveTools(calls, "no tools yet")).toEqual(calls);
    expect(
      dropSettledLiveTools(
        calls,
        '\n\n## Tool: grep\n\nFound 2 results for "needle".\n<!-- /tool -->\n\n',
      ),
    ).toEqual([]);
  });
});
