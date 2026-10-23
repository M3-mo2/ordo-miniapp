import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThinkingPanel } from "@/components/thinking-panel";

// docs/miniapp-api.md §5 "Reasoning / thinking": the `reasoning` SSE frames are
// a transient live signal. The panel shows them in a collapsible block and must
// vanish entirely when there is no reasoning (a non-reasoning provider), so a
// plain turn is visually unchanged.

afterEach(() => {
  cleanup();
});

describe("ThinkingPanel", () => {
  it("renders nothing when there is no reasoning text", () => {
    render(<ThinkingPanel text="" />);

    expect(screen.queryByTestId("thinking-panel")).not.toBeInTheDocument();
  });

  it("shows the reasoning text and a streaming label", () => {
    render(<ThinkingPanel text="We need to think." streaming />);

    expect(screen.getByTestId("thinking-panel")).toBeInTheDocument();
    expect(screen.getByTestId("thinking-content")).toHaveTextContent("We need to think.");
    expect(screen.getByText("Thinking…")).toBeInTheDocument();
  });

  it("uses a settled label once the reasoning phase is done", () => {
    render(<ThinkingPanel text="done thinking" streaming={false} />);

    expect(screen.getByText("Thinking")).toBeInTheDocument();
  });

  it("collapses and expands the reasoning on trigger click", async () => {
    const user = userEvent.setup();
    render(<ThinkingPanel text="reasoning body" />);

    // Open by default.
    expect(screen.getByTestId("thinking-content")).toBeInTheDocument();

    await user.click(screen.getByTestId("thinking-trigger"));
    expect(screen.queryByTestId("thinking-content")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("thinking-trigger"));
    expect(screen.getByTestId("thinking-content")).toBeInTheDocument();
  });
});
