import { describe, expect, it } from "vitest";
import {
  applyToolCall,
  filenameFromPartialArgs,
  liveVerb,
  toLiveTools,
  type LiveToolCall,
} from "@/lib/live-tools";

// docs/miniapp-api.md §5 "Live tool calls": `tool_call` frames carry a raw
// fragment `a` of a tool call's JSON arguments that the client concatenates per
// index. This module is the pure accumulator; these tests pin its contract:
// fragments concatenate per index, and the filename is only shown once its
// value is complete (never truncated or guessed).

describe("applyToolCall", () => {
  it("appends a new call and concatenates later fragments by index", () => {
    let calls: LiveToolCall[] = [];
    calls = applyToolCall(calls, 0, "create_file", '{"file');
    calls = applyToolCall(calls, 0, "", 'name":"m');
    calls = applyToolCall(calls, 0, "", 'ain.py","content":"x"}');

    expect(calls).toHaveLength(1);
    expect(calls[0].name).toBe("create_file");
    expect(calls[0].args).toBe('{"filename":"main.py","content":"x"}');
  });

  it("keeps multiple calls separate and never mutates the input", () => {
    const base = applyToolCall([], 1, "grep", '{"q":"a"}');
    const next = applyToolCall(base, 0, "read_file", '{"filename":"a.py"}');

    expect(base).toHaveLength(1);
    // Insertion (arrival) order is preserved; the new call is appended.
    expect(next.map((c) => c.index)).toEqual([1, 0]);
    expect(next[1].name).toBe("read_file");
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
  it("derives name and filename for each accumulated call", () => {
    const calls: LiveToolCall[] = [
      { index: 0, name: "create_file", args: '{"filename":"main.py"' },
      { index: 1, name: "grep", args: '{"query":"x"' },
    ];

    expect(toLiveTools(calls)).toEqual([
      { index: 0, name: "create_file", filename: "main.py" },
      { index: 1, name: "grep", filename: null },
    ]);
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
