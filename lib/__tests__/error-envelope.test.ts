import { describe, expect, it } from "vitest";
import { OrdoError } from "@/lib/types";
import { errorBody } from "@/lib/route-helpers";

// S-10 — the bounded error body, unit level.
//
// docs/miniapp-api.md §3 allows exactly `{ code }`, plus `channels` on
// `not_subscribed`. Anything else Ordo (or something echoing a relayed request)
// puts in the body must not reach the browser.

const channel = {
  target: "@news",
  title: "News",
  url: "https://t.me/news",
};

describe("errorBody", () => {
  it("drops the payload for a code that carries no fields", () => {
    const error = new OrdoError("no_balance", 403, {
      code: "no_balance",
      detail: "internal ledger ref 4471",
      api_key: "sk-live-nope",
    });

    expect(errorBody(error)).toEqual({ code: "no_balance" });
  });

  it("keeps a well-formed channels list on not_subscribed", () => {
    const error = new OrdoError("not_subscribed", 403, {
      code: "not_subscribed",
      channels: [channel],
    });

    expect(errorBody(error)).toEqual({ code: "not_subscribed", channels: [channel] });
  });

  it("strips extra fields from a channel entry", () => {
    const error = new OrdoError("not_subscribed", 403, {
      channels: [{ ...channel, invited_by: 12345 }],
    });

    expect(errorBody(error).channels).toEqual([channel]);
  });

  it("drops a channel with a non-http(s) url", () => {
    const error = new OrdoError("not_subscribed", 403, {
      channels: [channel, { target: "@x", title: "X", url: "javascript:alert(1)" }],
    });

    expect(errorBody(error).channels).toEqual([channel]);
  });

  it("drops a channel with missing or oversize fields", () => {
    const error = new OrdoError("not_subscribed", 403, {
      channels: [
        { target: "@a" },
        { target: "@b", title: "B", url: "https://t.me/" + "b".repeat(600) },
        channel,
      ],
    });

    expect(errorBody(error).channels).toEqual([channel]);
  });

  it("treats a non-array channels field as absent", () => {
    const error = new OrdoError("not_subscribed", 403, { channels: "@news" });

    expect(errorBody(error)).toEqual({ code: "not_subscribed" });
  });

  it("caps the number of channels", () => {
    const error = new OrdoError("not_subscribed", 403, {
      channels: Array.from({ length: 50 }, (_, index) => ({
        ...channel,
        target: "@news" + index,
      })),
    });

    expect(errorBody(error).channels).toHaveLength(20);
  });

  it("works when Ordo sent no body at all", () => {
    expect(errorBody(new OrdoError("not_found", 404))).toEqual({ code: "not_found" });
  });

  it("works when the payload is not an object", () => {
    const error = new OrdoError("error", 500, "gateway exploded");

    expect(errorBody(error)).toEqual({ code: "error" });
  });
});
