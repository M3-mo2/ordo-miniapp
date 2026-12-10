import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { OpenInTelegram } from "@/components/open-in-telegram";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("OpenInTelegram", () => {
  it("opens the bot when a bot URL is configured", () => {
    vi.stubEnv("NEXT_PUBLIC_BOT_URL", "https://t.me/OrdoBot");

    render(<OpenInTelegram />);

    expect(screen.getByTestId("open-in-telegram")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /open in telegram/i }),
    ).toHaveAttribute("href", "https://t.me/OrdoBot");
  });

  it("does not render a broken link without a bot URL", () => {
    vi.stubEnv("NEXT_PUBLIC_BOT_URL", "");

    render(<OpenInTelegram />);

    expect(
      screen.queryByRole("link", { name: /open in telegram/i }),
    ).not.toBeInTheDocument();
  });
});
