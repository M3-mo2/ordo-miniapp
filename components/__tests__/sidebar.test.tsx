import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Sidebar, formatRelativeTime, groupByAge } from "@/components/sidebar";
import type { Conversation } from "@/lib/types";

// Task 10: the conversation sidebar (spec §2 "Conversation sidebar": list of
// conversations with title + relative time, click to switch, "+ New").
//
// docs/miniapp-api.md §4 `GET /api/conversations` returns conversation meta
// objects `{ id, title, created_at, updated_at, message_count }` **newest-first
// by `updated_at`**; §7 repeats the same field list. The sidebar is
// presentational (Ruling F2/F3): it renders the list it is handed and calls the
// injected `onSelect` / `onNew` / `onClose` — it never fetches and never owns
// the selected-conversation state (Task 11 wires that).
//
// `formatRelativeTime` is exported as a named pure function so the time
// rendering can be unit-tested without a render, mirroring `formatCents` in
// `top-bar.tsx`. It takes an optional `now` so the thresholds are deterministic
// in tests.

afterEach(() => {
  cleanup();
});

/** A conversation meta object with only the fields a row needs. */
function conv(
  id: string,
  title: string,
  updatedAt: string,
): Conversation {
  return {
    id,
    title,
    created_at: updatedAt,
    updated_at: updatedAt,
    message_count: 0,
  };
}

/** An ISO timestamp `secondsAgo` before now, for relative-time assertions. */
function secondsAgoIso(secondsAgo: number): string {
  return new Date(Date.now() - secondsAgo * 1000).toISOString();
}

function renderSidebar(
  overrides: Partial<Parameters<typeof Sidebar>[0]> = {},
) {
  const onSelect = vi.fn();
  const onNew = vi.fn();
  const onClose = vi.fn();
  const utils = render(
    <Sidebar
      conversations={[]}
      currentId={null}
      onSelect={onSelect}
      onNew={onNew}
      open
      onClose={onClose}
      {...overrides}
    />,
  );
  return { onSelect, onNew, onClose, ...utils };
}

describe("formatRelativeTime", () => {
  // A fixed reference instant so the thresholds are exact, not clock-dependent.
  const NOW = Date.parse("2026-10-21T12:00:00Z");
  const at = (isoSecondsAgo: number) =>
    new Date(NOW - isoSecondsAgo * 1000).toISOString();

  it("renders 'just now' under a minute", () => {
    expect(formatRelativeTime(at(0), NOW)).toBe("just now");
    expect(formatRelativeTime(at(45), NOW)).toBe("just now");
  });

  it("renders minutes", () => {
    expect(formatRelativeTime(at(60), NOW)).toBe("1m ago");
    expect(formatRelativeTime(at(5 * 60), NOW)).toBe("5m ago");
    expect(formatRelativeTime(at(59 * 60), NOW)).toBe("59m ago");
  });

  it("renders hours", () => {
    expect(formatRelativeTime(at(60 * 60), NOW)).toBe("1h ago");
    expect(formatRelativeTime(at(3 * 60 * 60), NOW)).toBe("3h ago");
    expect(formatRelativeTime(at(23 * 60 * 60), NOW)).toBe("23h ago");
  });

  it("renders days", () => {
    expect(formatRelativeTime(at(24 * 60 * 60), NOW)).toBe("1d ago");
    expect(formatRelativeTime(at(2 * 24 * 60 * 60), NOW)).toBe("2d ago");
  });

  it("renders an older date instead of 'ago'", () => {
    const older = formatRelativeTime(at(40 * 24 * 60 * 60), NOW);
    expect(older).not.toMatch(/ago/);
    expect(older).toMatch(/[A-Za-z]{3}/);
  });

  it("clamps a future timestamp to 'just now'", () => {
    expect(formatRelativeTime(at(-30), NOW)).toBe("just now");
  });

  it("returns an empty string for an unparsable timestamp", () => {
    expect(formatRelativeTime("not-a-date", NOW)).toBe("");
  });
});

describe("Sidebar", () => {
  it("renders conversations newest-first with relative times", () => {
    // Deliberately unsorted input: the sidebar must render by `updated_at`
    // descending (the server is newest-first; this is the defensive counterpart).
    const older = conv("c_old", "Weekend plans", secondsAgoIso(3 * 60 * 60));
    const newest = conv("c_new", "Morning notes", secondsAgoIso(5 * 60));
    const middle = conv("c_mid", "Trip research", secondsAgoIso(2 * 24 * 60 * 60));

    renderSidebar({ conversations: [older, middle, newest] });

    const rows = screen.getAllByTestId("sidebar-conversation");
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("Morning notes"),
      expect.stringContaining("Weekend plans"),
      expect.stringContaining("Trip research"),
    ]);
    // Each row shows its relative time from `updated_at`, newest-first.
    expect(rows[0]).toHaveTextContent("5m ago");
    expect(rows[1]).toHaveTextContent("3h ago");
    expect(rows[2]).toHaveTextContent("2d ago");
  });

  it("calls onSelect with the conversation id and closes", async () => {
    const user = userEvent.setup();
    const { onSelect, onClose, onNew } = renderSidebar({
      conversations: [conv("c_1", "Morning notes", secondsAgoIso(5 * 60))],
    });

    await user.click(screen.getByTestId("sidebar-conversation"));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("c_1");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onNew).not.toHaveBeenCalled();
  });

  it("calls onNew and closes", async () => {
    const user = userEvent.setup();
    const { onNew, onClose, onSelect } = renderSidebar({
      conversations: [conv("c_1", "Morning notes", secondsAgoIso(5 * 60))],
    });

    await user.click(screen.getByTestId("sidebar-new"));

    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("shows an empty state when there are none", () => {
    renderSidebar({ conversations: [] });

    expect(screen.getByTestId("sidebar-empty")).toBeInTheDocument();
    expect(screen.queryAllByTestId("sidebar-conversation")).toHaveLength(0);
    // The way out of the empty state is still available.
    expect(screen.getByTestId("sidebar-new")).toBeInTheDocument();
  });

  it("marks the current conversation", () => {
    renderSidebar({
      conversations: [
        conv("c_1", "Morning notes", secondsAgoIso(5 * 60)),
        conv("c_2", "Trip research", secondsAgoIso(2 * 24 * 60 * 60)),
      ],
      currentId: "c_2",
    });

    const rows = screen.getAllByTestId("sidebar-conversation");
    // Rows are newest-first: c_1 then c_2.
    expect(rows[0]).not.toHaveAttribute("aria-current", "true");
    expect(rows[1]).toHaveAttribute("aria-current", "true");
  });

  it("closes when the backdrop is clicked", async () => {
    const user = userEvent.setup();
    const { onClose, onSelect, onNew } = renderSidebar({
      conversations: [conv("c_1", "Morning notes", secondsAgoIso(5 * 60))],
    });

    await user.click(screen.getByTestId("sidebar-backdrop"));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onNew).not.toHaveBeenCalled();
  });

  it("renders nothing when closed", () => {
    renderSidebar({
      open: false,
      conversations: [conv("c_1", "Morning notes", secondsAgoIso(5 * 60))],
    });

    expect(screen.queryByTestId("sidebar")).not.toBeInTheDocument();
  });
});


describe("groupByAge", () => {
  const NOW = Date.parse("2026-12-11T12:00:00Z");
  const at = (hoursAgo: number) =>
    new Date(NOW - hoursAgo * 3600 * 1000).toISOString();

  it("buckets today, the last week and everything older", () => {
    const groups = groupByAge(
      [
        conv("c_1", "Today", at(2)),
        conv("c_2", "Four days", at(4 * 24)),
        conv("c_3", "Last month", at(40 * 24)),
      ],
      NOW,
    );

    expect(groups.map((g) => g.label)).toEqual([
      "Today",
      "Previous 7 days",
      "Earlier",
    ]);
    expect(groups.map((g) => g.items.map((i) => i.id))).toEqual([
      ["c_1"],
      ["c_2"],
      ["c_3"],
    ]);
  });

  it("drops empty buckets instead of rendering a bare heading", () => {
    const groups = groupByAge([conv("c_1", "Old", at(30 * 24))], NOW);

    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe("Earlier");
  });

  it("treats an unparsable date as old rather than dropping the row", () => {
    const groups = groupByAge(
      [{ ...conv("c_1", "Broken", ""), updated_at: "not-a-date" }],
      NOW,
    );

    expect(groups).toHaveLength(1);
    expect(groups[0].items).toHaveLength(1);
  });

  it("renders a heading per non-empty group", () => {
    renderSidebar({
      conversations: [
        conv("c_1", "Morning notes", secondsAgoIso(60)),
        conv("c_2", "Trip research", secondsAgoIso(3 * 24 * 60 * 60)),
      ],
    });

    expect(screen.getByText("Today")).toBeInTheDocument();
    expect(screen.getByText("Previous 7 days")).toBeInTheDocument();
    expect(screen.getAllByTestId("sidebar-conversation")).toHaveLength(2);
  });
});

describe("audit: the sheet behaves like a modal", () => {
  const rows = [
    conv("c1", "One", secondsAgoIso(30)),
    conv("c2", "Two", secondsAgoIso(120)),
  ];

  it("moves focus in, closes on Escape and restores the opener", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const opener = document.createElement("button");
    opener.textContent = "Open";
    document.body.appendChild(opener);
    opener.focus();

    const { unmount } = render(
      <Sidebar
        conversations={rows}
        currentId={null}
        onSelect={vi.fn()}
        onNew={vi.fn()}
        open
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Conversations" });
    expect(dialog).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);

    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });

  it("wraps Tab inside the panel", async () => {
    const user = userEvent.setup();
    render(
      <Sidebar
        conversations={rows}
        currentId={null}
        onSelect={vi.fn()}
        onNew={vi.fn()}
        open
        onClose={vi.fn()}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Conversations" });
    const focusables = dialog.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    last.focus();
    await user.tab();
    expect(first).toHaveFocus();

    first.focus();
    await user.tab({ shift: true });
    expect(last).toHaveFocus();
  });

  it("refreshes the relative times while the sheet stays open", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
    try {
      const veryRecent = new Date(
        Date.parse("2026-12-14T12:00:00Z") - 30_000,
      ).toISOString();
      render(
        <Sidebar
          conversations={[conv("c1", "One", veryRecent)]}
          currentId={null}
          onSelect={vi.fn()}
          onNew={vi.fn()}
          open
          onClose={vi.fn()}
        />,
      );
      expect(screen.getByTestId("sidebar-conversation")).toHaveTextContent(
        "just now",
      );

      // Five minutes pass with the sheet open: the row must not still lie.
      vi.setSystemTime(new Date("2026-12-14T12:04:00Z"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(screen.getByTestId("sidebar-conversation")).toHaveTextContent(
        "5m ago",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
