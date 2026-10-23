import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { LiveToolCard } from "@/components/live-tool-card";

// docs/miniapp-api.md §5 "Live tool calls": the live card shows a tool call as
// its arguments stream, so a big file gives immediate feedback ("Creating
// main.py…") instead of a silent wait. It renders nothing with no live tools.

afterEach(() => {
  cleanup();
});

describe("LiveToolCard", () => {
  it("renders nothing when there are no live tools", () => {
    render(<LiveToolCard tools={[]} />);

    expect(screen.queryByTestId("live-tool-card")).not.toBeInTheDocument();
  });

  it("shows the verb and filename once known", () => {
    render(<LiveToolCard tools={[{ index: 0, name: "create_file", filename: "main.py" }]} />);

    const row = screen.getByTestId("live-tool-row");
    expect(row).toHaveTextContent("Creating");
    expect(row).toHaveTextContent("main.py");
  });

  it("shows the verb alone while the filename is unknown", () => {
    render(<LiveToolCard tools={[{ index: 0, name: "create_file", filename: null }]} />);

    const row = screen.getByTestId("live-tool-row");
    expect(row).toHaveTextContent("Creating");
    expect(row).not.toHaveTextContent("main.py");
  });

  it("renders one row per live tool", () => {
    render(
      <LiveToolCard
        tools={[
          { index: 0, name: "create_file", filename: "a.py" },
          { index: 1, name: "create_file", filename: "b.py" },
        ]}
      />,
    );

    expect(screen.getAllByTestId("live-tool-row")).toHaveLength(2);
    expect(screen.getByTestId("live-tool-card")).toHaveTextContent("a.py");
    expect(screen.getByTestId("live-tool-card")).toHaveTextContent("b.py");
  });
});
