import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionTimeline } from "@/components/session-timeline";

// components/session-timeline.tsx — one assistant turn's tool activity as a
// single collapsed line that expands into a vertical trace. These tests pin
// the resting label, the empty (no-tools) case, and the expand behavior.

afterEach(() => {
  cleanup();
});

const CONTENT =
  "## Tool: read_file\n\nContents of 'config.py' (12 lines)\n\n1: x\n\n" +
  "## Tool: read_file\n\nContents of 'notes.txt' (3 lines)\n\n1: y";

describe("SessionTimeline", () => {
  it("renders nothing when the reply has no tool sections", () => {
    const { container } = render(
      <SessionTimeline content="Just some prose." streaming={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the collapsed resting label and hides the steps", () => {
    render(<SessionTimeline content={CONTENT} streaming={false} />);

    expect(screen.getByText("2 steps")).toBeInTheDocument();
    // The steps and their chips live inside the collapsed panel.
    expect(screen.queryByText("config.py")).not.toBeInTheDocument();
    expect(screen.getByRole("button")).toHaveAttribute("aria-expanded", "false");
  });

  it("reports the changed-file count for modifying tools", () => {
    const content =
      "## Tool: create_file\n\nCreated 'config.py' (10 characters).\n\n" +
      "## Tool: read_file\n\nContents of 'notes.txt' (1 lines)\n\n1: x";
    render(<SessionTimeline content={content} streaming={false} />);

    expect(screen.getByText("2 steps · 1 file changed")).toBeInTheDocument();
  });

  it("expands to reveal a step's verb and chip on click", async () => {
    const user = userEvent.setup();
    render(<SessionTimeline content={CONTENT} streaming={false} />);

    const trigger = screen.getByRole("button");
    await user.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("config.py")).toBeInTheDocument();
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    expect(screen.getAllByText("Read")).toHaveLength(2);
  });

  it("shows the active label while streaming", () => {
    render(<SessionTimeline content={CONTENT} streaming />);

    expect(screen.getByText("Working")).toBeInTheDocument();
  });
});
