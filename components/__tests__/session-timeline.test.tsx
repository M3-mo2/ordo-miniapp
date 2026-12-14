import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionTimeline } from "@/components/session-timeline";
import { toTimelineBlocks } from "@/lib/tool-timeline";
import type { TimelineBlock } from "@/lib/tool-timeline";

// components/session-timeline.tsx — one run of tool activity as a single
// collapsed line that expands into a vertical trace. These tests pin the
// resting label, the empty case, and the expand behavior. The component is
// props-driven; the thread derives its props from `toTimelineBlocks`.

afterEach(() => {
  cleanup();
});

const CONTENT =
  "## Tool: read_file\n\nContents of 'config.py' (12 lines)\n\n1: x\n\n" +
  "## Tool: read_file\n\nContents of 'notes.txt' (3 lines)\n\n1: y";

/** The first tool block's steps/stats for a reply, as the thread would pass. */
function toolsBlock(content: string) {
  const block = toTimelineBlocks(content).find(
    (candidate): candidate is Extract<TimelineBlock, { type: "tools" }> =>
      candidate.type === "tools",
  );
  if (!block) throw new Error("no tool block");
  return block;
}

describe("SessionTimeline", () => {
  it("renders nothing when the run has no steps", () => {
    const { container } = render(
      <SessionTimeline steps={[]} stats={[]} streaming={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the collapsed resting label and hides the steps", () => {
    const { steps, stats } = toolsBlock(CONTENT);
    render(<SessionTimeline steps={steps} stats={stats} streaming={false} />);

    expect(screen.getByText("2 steps")).toBeInTheDocument();
    // The steps and their chips live inside the collapsed panel.
    expect(screen.queryByText("config.py")).not.toBeInTheDocument();
    expect(screen.getByRole("button")).toHaveAttribute("aria-expanded", "false");
  });

  it("reports the changed-file count for modifying tools", () => {
    const content =
      "## Tool: create_file\n\nCreated 'config.py' (10 characters).\n\n" +
      "## Tool: read_file\n\nContents of 'notes.txt' (1 lines)\n\n1: x";
    const { steps, stats } = toolsBlock(content);
    render(<SessionTimeline steps={steps} stats={stats} streaming={false} />);

    expect(screen.getByText("2 steps · 1 file changed")).toBeInTheDocument();
  });

  it("expands to reveal a step's verb and chip on click", async () => {
    const user = userEvent.setup();
    const { steps, stats } = toolsBlock(CONTENT);
    render(<SessionTimeline steps={steps} stats={stats} streaming={false} />);

    const trigger = screen.getByRole("button");
    await user.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("config.py")).toBeInTheDocument();
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    expect(screen.getAllByText("Read")).toHaveLength(2);
  });

  it("shows the active label while streaming", () => {
    const { steps, stats } = toolsBlock(CONTENT);
    render(<SessionTimeline steps={steps} stats={stats} streaming />);

    // The trigger crossfades two labels in the same grid cell; its accessible
    // name is the active one, not both.
    expect(screen.getByRole("button")).toHaveAccessibleName(
      /^Working, 2 steps/,
    );
  });

  it("does not announce a settled run as 'Working'", () => {
    const { steps, stats } = toolsBlock(CONTENT);
    render(<SessionTimeline steps={steps} stats={stats} streaming={false} />);

    const trigger = screen.getByRole("button");
    expect(trigger).toHaveAccessibleName("2 steps");
    expect(trigger).not.toHaveAccessibleName(/Working/);
  });
});
