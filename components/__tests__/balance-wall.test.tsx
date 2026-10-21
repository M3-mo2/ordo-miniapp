import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BalanceWall } from "@/components/balance-wall";

// Task 9: the balance wall (docs/miniapp-api.md §3 `no_balance`, §4
// `GET /api/me`, §8(b) step 2, §9 non-goal "no balance top-up inside the
// Mini App"). The wall is shown when `balance_cents <= 0`; it explains the
// block, deep-links the user back to the bot to top up, and offers a retry
// that re-checks the balance.
//
// `NEXT_PUBLIC_BOT_URL` handling: the component reads
// `process.env.NEXT_PUBLIC_BOT_URL` **at render time**. In a production Next
// build the value is inlined by the bundler; under vitest/jsdom the source is
// transformed by Vite (no Next inlining), so the expression is evaluated
// against the live `process.env` and `vi.stubEnv` can drive it. A falsy value
// (`undefined` or empty) means the link must not be rendered broken.

const BOT_URL = "https://t.me/OrdoTestBot";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

function renderWall(
  overrides: Partial<Parameters<typeof BalanceWall>[0]> = {},
) {
  const onRetry = vi.fn(async () => {});
  render(<BalanceWall balanceCents={0} onRetry={onRetry} {...overrides} />);
  return { onRetry };
}

describe("BalanceWall", () => {
  it("links to the bot url", () => {
    vi.stubEnv("NEXT_PUBLIC_BOT_URL", BOT_URL);
    renderWall();

    const link = screen.getByRole("link", { name: /top up/i });
    expect(link).toHaveAttribute("href", BOT_URL);
    expect(link).toHaveAttribute("target", "_blank");
    const rel = link.getAttribute("rel") ?? "";
    expect(rel).toContain("noopener");
    expect(rel).toContain("noreferrer");
  });

  it("offers a retry that re-checks the balance", async () => {
    vi.stubEnv("NEXT_PUBLIC_BOT_URL", BOT_URL);
    const user = userEvent.setup();

    let resolveRetry: () => void = () => {};
    const onRetry = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRetry = resolve;
        }),
    );
    render(<BalanceWall balanceCents={0} onRetry={onRetry} />);

    const retry = screen.getByRole("button", { name: /check again/i });
    await user.click(retry);

    expect(onRetry).toHaveBeenCalledTimes(1);
    // Pending while the re-check runs, and a second click must not fire again.
    expect(retry).toBeDisabled();
    expect(retry).toHaveAttribute("aria-busy", "true");
    await user.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Once it resolves the pending state clears.
    resolveRetry();
    await waitFor(() => expect(retry).not.toBeDisabled());
    expect(retry).toHaveAttribute("aria-busy", "false");
  });

  it("renders the explanation and the current balance", () => {
    vi.stubEnv("NEXT_PUBLIC_BOT_URL", BOT_URL);
    renderWall();

    expect(screen.getByTestId("balance-wall")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: /out of balance/i }),
    ).toBeInTheDocument();
    expect(screen.getByText(/top up in the ordo bot/i)).toBeInTheDocument();
    // The zero balance is shown with the shared money formatter.
    expect(screen.getByTestId("balance-wall-balance")).toHaveTextContent(
      "$0.00",
    );
  });

  it("renders no broken link when the bot url is unset", () => {
    vi.stubEnv("NEXT_PUBLIC_BOT_URL", "");
    renderWall();

    // No anchor at all — never an empty/undefined href.
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByTestId("balance-wall-no-bot-url")).toBeInTheDocument();
    // The retry path is still available even without the deep link.
    expect(
      screen.getByRole("button", { name: /check again/i }),
    ).toBeInTheDocument();
  });
});
