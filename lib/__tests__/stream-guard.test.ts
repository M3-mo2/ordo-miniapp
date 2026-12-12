import { afterEach, describe, expect, it, vi } from "vitest";
import {
  releaseOnClose,
  STREAM_MAX_MS_FALLBACK,
  streamGuard,
  streamMaxMs,
} from "@/lib/route-helpers";

// S-5 — the stream guard, unit level.
//
// `streamGuard` folds the client's abort signal and a hard deadline into the
// one signal handed to the upstream `fetch`; `releaseOnClose` releases that
// guard when the piped body finishes. Together they are what stops an
// abandoned turn from running (and billing) to completion.

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("streamMaxMs", () => {
  it("falls back to ten minutes when unset", () => {
    expect(streamMaxMs()).toBe(STREAM_MAX_MS_FALLBACK);
  });

  it("reads ORDO_STREAM_MAX_MS", () => {
    vi.stubEnv("ORDO_STREAM_MAX_MS", "1500");
    expect(streamMaxMs()).toBe(1500);
  });

  it("ignores a nonsense ORDO_STREAM_MAX_MS", () => {
    vi.stubEnv("ORDO_STREAM_MAX_MS", "soon");
    expect(streamMaxMs()).toBe(STREAM_MAX_MS_FALLBACK);
  });
});

describe("streamGuard", () => {
  it("aborts when the client signal aborts", () => {
    const client = new AbortController();
    const guard = streamGuard(client.signal, 60_000);

    expect(guard.signal.aborted).toBe(false);
    client.abort();
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  it("aborts immediately when the client signal is already aborted", () => {
    const client = new AbortController();
    client.abort();

    const guard = streamGuard(client.signal, 60_000);
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  it("aborts when the maximum duration passes", () => {
    vi.useFakeTimers();
    const guard = streamGuard(undefined, 1_000);

    expect(guard.signal.aborted).toBe(false);
    vi.advanceTimersByTime(999);
    expect(guard.signal.aborted).toBe(false);
    vi.advanceTimersByTime(2);
    expect(guard.signal.aborted).toBe(true);
    guard.dispose();
  });

  it("does not fire the deadline after dispose", () => {
    vi.useFakeTimers();
    const client = new AbortController();
    const guard = streamGuard(client.signal, 1_000);

    guard.dispose();
    vi.advanceTimersByTime(5_000);
    expect(guard.signal.aborted).toBe(false);
  });

  it("stops following the client signal after dispose", () => {
    const client = new AbortController();
    const guard = streamGuard(client.signal, 60_000);

    guard.dispose();
    client.abort();
    expect(guard.signal.aborted).toBe(false);
  });
});

describe("releaseOnClose", () => {
  it("releases once when the body is fully read", async () => {
    const dispose = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });

    const wrapped = releaseOnClose(source, dispose);
    const reader = wrapped.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) chunks.push(value);
    }

    expect(chunks).toHaveLength(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("releases when the consumer cancels the body", async () => {
    const dispose = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
    });

    const wrapped = releaseOnClose(source, dispose);
    await wrapped.cancel("client went away");

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("closes quietly when the socket aborted mid-stream", async () => {
    // A closed tab surfaces as `terminated` / AbortError / a premature close.
    // Erroring the wrapper there makes the framework log a full pipe failure
    // for an ordinary hang-up, which is how a benign event trains everyone to
    // ignore the error log.
    for (const abort of [
      Object.assign(new Error("terminated"), { name: "AbortError" }),
      Object.assign(new Error("other side closed"), { code: "ERR_STREAM_PREMATURE_CLOSE" }),
      new Error("terminated"),
    ]) {
      const dispose = vi.fn();
      let calls = 0;
      const source = new ReadableStream<Uint8Array>({
        pull(controller) {
          calls += 1;
          if (calls === 1) {
            controller.enqueue(new Uint8Array([1]));
            return;
          }
          throw abort;
        },
      });

      const reader = releaseOnClose(source, dispose).getReader();
      expect((await reader.read()).done).toBe(false);
      // The next read ends the stream instead of rejecting.
      expect((await reader.read()).done).toBe(true);
      expect(dispose).toHaveBeenCalledTimes(1);
    }
  });

  it("still propagates a real upstream failure", async () => {
    const dispose = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("upstream exploded");
      },
    });

    const reader = releaseOnClose(source, dispose).getReader();
    await expect(reader.read()).rejects.toThrow("upstream exploded");
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
