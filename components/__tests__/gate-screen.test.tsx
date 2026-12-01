import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { GateScreen } from "@/components/gate-screen";
import type { GateState } from "@/lib/types";

// Task 8: the subscription gate screen (docs/miniapp-api.md §8(a) step 2-3 and
// the `not_subscribed` / `GET /api/gate` shapes in §3/§4).
//
// The screen is presentational: the parent injects `onRecheck` (which it backs
// with `POST /api/gate/check`) and re-evaluates `useBootstrap` afterwards. The
// component only renders the blocked state, calls `onRecheck` on demand, and
// reflects the outcome locally — it never fetches (Ruling F5).

afterEach(() => {
  cleanup();
});

const CHANNELS: GateState["channels"] = [
  { target: "@ordo_news", title: "Ordo News", url: "https://t.me/ordo_news" },
  {
    target: "-1001234567890",
    title: "Ordo Group",
    url: "https://t.me/c/1234567890",
  },
];

function gateState(overrides: Partial<GateState> = {}): GateState {
  return { subscribed: false, channels: CHANNELS, ...overrides };
}

function renderGate(
  overrides: Partial<Parameters<typeof GateScreen>[0]> = {},
) {
  const onRecheck = vi.fn(async () => false);
  render(<GateScreen gate={gateState()} onRecheck={onRecheck} {...overrides} />);
  return { onRecheck };
}

describe("GateScreen", () => {
  it("lists every channel with its url", () => {
    renderGate();

    // Each pending channel title is shown, each with a Join link that opens
    // that channel's public/deep-link url in a new tab.
    expect(screen.getByText("Ordo News")).toBeInTheDocument();
    expect(screen.getByText("Ordo Group")).toBeInTheDocument();

    const links = screen.getAllByRole("link", { name: /join/i });
    expect(links).toHaveLength(CHANNELS.length);

    expect(links[0]).toHaveAttribute("href", CHANNELS[0].url);
    expect(links[1]).toHaveAttribute("href", CHANNELS[1].url);

    for (const link of links) {
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noreferrer noopener");
    }
  });

  it("calls onRecheck and reports success when the server flips to subscribed", async () => {
    const user = userEvent.setup();
    const onRecheck = vi.fn(async () => true);
    render(<GateScreen gate={gateState()} onRecheck={onRecheck} />);

    await user.click(
      screen.getByRole("button", { name: /i've joined/i }),
    );

    expect(onRecheck).toHaveBeenCalledTimes(1);
    // The component signals success itself (the parent's `useBootstrap`
    // re-evaluation is what actually advances to chat — see the task report).
    expect(await screen.findByTestId("gate-success")).toBeInTheDocument();
  });

  it("stays blocked with a message when still not subscribed", async () => {
    const user = userEvent.setup();
    const { onRecheck } = renderGate();

    await user.click(
      screen.getByRole("button", { name: /i've joined/i }),
    );

    expect(onRecheck).toHaveBeenCalledTimes(1);
    // The blocked screen stays put and explains why the retry did not work.
    expect(await screen.findByTestId("gate-still-blocked")).toBeInTheDocument();
    expect(screen.getByTestId("gate-screen")).toBeInTheDocument();
    expect(screen.queryByTestId("gate-success")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /i've joined/i }),
    ).toBeInTheDocument();
  });

  it("handles an empty channel list gracefully", () => {
    renderGate({ gate: gateState({ channels: [] }) });

    expect(screen.getByTestId("gate-screen")).toBeInTheDocument();
    expect(screen.getByText(/no channels to join/i)).toBeInTheDocument();
    expect(screen.queryAllByRole("link")).toHaveLength(0);
    // The recheck action is still offered even with nothing to list.
    expect(
      screen.getByRole("button", { name: /i've joined/i }),
    ).toBeInTheDocument();
  });

  it("disables the recheck button while the check is pending", async () => {
    const user = userEvent.setup();
    let resolveCheck: (value: boolean) => void = () => {};
    const onRecheck = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    render(<GateScreen gate={gateState()} onRecheck={onRecheck} />);

    const button = screen.getByRole("button", { name: /i've joined/i });
    await user.click(button);

    expect(onRecheck).toHaveBeenCalledTimes(1);
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");

    // A second click while pending must not fire a second check.
    await user.click(button);
    expect(onRecheck).toHaveBeenCalledTimes(1);

    resolveCheck(false);
    expect(
      await screen.findByTestId("gate-still-blocked"),
    ).toBeInTheDocument();
  });

  it("renders the blocked explanation so the user knows what to do", () => {
    renderGate();

    const screenEl = screen.getByTestId("gate-screen");
    expect(
      within(screenEl).getByRole("heading", {
        name: /join our channels to continue/i,
      }),
    ).toBeInTheDocument();
  });

  it("never renders a non-http(s) channel url as a link (S-13 / F1)", () => {
    // `channel.url` is a verbatim proxy of Ordo's channel record (lib/types.ts),
    // and react-dom does not filter href schemes. A `javascript:` value would
    // run in our origin with the session cookie live, so the row must degrade
    // to a label instead — without losing the title or the recheck button.
    render(
      <GateScreen
        gate={gateState({
          channels: [
            { target: "@evil", title: "Evil", url: "javascript:alert(1)" },
            {
              target: "@evil2",
              title: "Data URL",
              url: "data:text/html,<script>alert(1)</script>",
            },
          ],
        })}
        onRecheck={vi.fn(async () => false)}
      />,
    );

    expect(screen.queryAllByRole("link")).toHaveLength(0);
    expect(screen.getByText("Evil")).toBeInTheDocument();
    expect(screen.getByText("Data URL")).toBeInTheDocument();
    expect(screen.getAllByTestId("gate-channel-unavailable")).toHaveLength(2);
    // The escape hatch still works, so a poisoned payload cannot trap the user.
    expect(
      screen.getByRole("button", { name: /i've joined/i }),
    ).toBeInTheDocument();
  });
});

