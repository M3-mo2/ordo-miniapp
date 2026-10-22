import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReadCallGroup, ToolCall } from "@/components/tool-call";

// components/tool-call.tsx — the presentational card that renders one tool
// section of an assistant reply. It shows the tool name, starts collapsed with
// a one-line summary, and reveals the full body through an accessible trigger.

afterEach(() => {
  cleanup();
});

describe("ToolCall", () => {
  const body = "line one\nline two";

  it("renders the tool name and a human status", () => {
    render(<ToolCall name="create_file" body={body} />);

    expect(screen.getByText("create_file")).toBeInTheDocument();
    expect(screen.getByText("Created")).toBeInTheDocument();
  });

  it("falls back to a generic status and wrench for unknown tools", () => {
    render(<ToolCall name="frobnicate" body={body} />);

    expect(screen.getByText("frobnicate")).toBeInTheDocument();
    expect(screen.getByText("Completed")).toBeInTheDocument();
  });

  it("is collapsed initially and hides the full body", () => {
    render(<ToolCall name="create_file" body={body} />);

    // The one-line summary is shown, but the second line is not rendered.
    expect(screen.getByText("line one")).toBeInTheDocument();
    expect(screen.queryByText(/line two/)).not.toBeInTheDocument();
    expect(
      document.querySelector('[data-slot="collapsible-content"]'),
    ).toHaveAttribute("hidden");

    expect(screen.getByRole("button")).toHaveAttribute("aria-expanded", "false");
  });

  it("expands the body when the trigger is clicked", async () => {
    const user = userEvent.setup();
    render(<ToolCall name="create_file" body={body} />);

    const trigger = screen.getByRole("button");
    await user.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/line two/)).toBeInTheDocument();
    expect(document.querySelector('[data-slot="collapsible-content"]')).not.toBeNull();
  });

  it("exposes an accessible trigger", () => {
    render(<ToolCall name="web_search" body="Found 3 results." />);

    // The trigger is a real button and its accessible name includes the tool.
    expect(
      screen.getByRole("button", { name: /web_search/ }),
    ).toBeInTheDocument();
  });
});

describe("ReadCallGroup", () => {
  const files = [
    { fileName: "a.py", content: "1: x\n2: y" },
    { fileName: "b.py", content: "1: z" },
  ];

  it("shows one chip per read file with no expanded panel", () => {
    render(<ReadCallGroup files={files} />);

    expect(screen.getByText("a.py")).toBeInTheDocument();
    expect(screen.getByText("b.py")).toBeInTheDocument();
    expect(screen.queryByText(/1: x/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "a.py" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("reveals a file's content when its chip is selected", async () => {
    const user = userEvent.setup();
    render(<ReadCallGroup files={files} />);

    await user.click(screen.getByRole("button", { name: "a.py" }));

    expect(screen.getByText(/1: x/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "a.py" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("auto-expands a single read", () => {
    render(<ReadCallGroup files={[{ fileName: "only.py", content: "1: hi" }]} />);

    expect(screen.getByText(/1: hi/)).toBeInTheDocument();
  });

  it("labels a filename-less entry generically", () => {
    render(<ReadCallGroup files={[{ fileName: null, content: "raw" }]} />);
    expect(screen.getByRole("button", { name: "file" })).toBeInTheDocument();
  });
});
