import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TopBar, formatCents } from "@/components/top-bar";
import { TypingIndicator } from "@/components/typing-indicator";

// Task 7: the top bar (spec §6.1 decision 2 — "☰ + '+ new' top-left, title
// centered, balance pill + gear top-right"). `formatCents` is exported as a
// named pure function so the money rendering is unit-testable without a
// render, mirroring how the app shows dollars everywhere (spec decision 14).

afterEach(() => {
  cleanup();
});

function renderTopBar(overrides: Partial<Parameters<typeof TopBar>[0]> = {}) {
  const onOpenSidebar = vi.fn();
  const onNewChat = vi.fn();
  render(
    <TopBar
      title="Morning notes"
      balanceCents={250}
      onOpenSidebar={onOpenSidebar}
      onNewChat={onNewChat}
      {...overrides}
    />,
  );
  return { onOpenSidebar, onNewChat };
}

describe("formatCents", () => {
  it("formats cents as dollars", () => {
    expect(formatCents(250)).toBe("$2.50");
    expect(formatCents(0)).toBe("$0.00");
    expect(formatCents(1234)).toBe("$12.34");
  });
});

describe("TopBar", () => {
  it("renders the title", () => {
    renderTopBar({ title: "Morning notes" });
    expect(screen.getByText("Morning notes")).toBeInTheDocument();
  });

  it("calls onOpenSidebar when the hamburger is clicked", async () => {
    const user = userEvent.setup();
    const { onOpenSidebar, onNewChat } = renderTopBar();

    await user.click(
      screen.getByRole("button", { name: /conversations/i }),
    );

    expect(onOpenSidebar).toHaveBeenCalledTimes(1);
    expect(onNewChat).not.toHaveBeenCalled();
  });

  it("calls onNewChat when + is clicked", async () => {
    const user = userEvent.setup();
    const { onOpenSidebar, onNewChat } = renderTopBar();

    await user.click(screen.getByRole("button", { name: /new chat/i }));

    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onOpenSidebar).not.toHaveBeenCalled();
  });

  it("renders the balance pill from balanceCents", () => {
    renderTopBar({ balanceCents: 250 });
    expect(screen.getByTestId("balance-pill")).toHaveTextContent("$2.50");
  });

  it("renders a zero balance as $0.00", () => {
    renderTopBar({ balanceCents: 0 });
    expect(screen.getByTestId("balance-pill")).toHaveTextContent("$0.00");
  });

  // Settings is a v1 non-goal (spec decision 5): the gear is visible but inert.
  it("renders an inert settings gear with no action", () => {
    renderTopBar();
    const gear = screen.getByRole("button", { name: /settings/i });
    expect(gear).toBeInTheDocument();
    expect(gear).toBeDisabled();
  });
});

describe("TypingIndicator", () => {
  it("renders", () => {
    render(<TypingIndicator />);
    expect(screen.getByTestId("typing-indicator")).toBeInTheDocument();
  });
});
