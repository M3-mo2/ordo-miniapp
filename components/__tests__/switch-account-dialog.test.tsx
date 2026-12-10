import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SwitchAccountDialog } from "@/components/switch-account-dialog";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SwitchAccountDialog", () => {
  it("names the situation and never switches on its own", () => {
    const onConfirm = vi.fn(async () => undefined);
    const onCancel = vi.fn(async () => undefined);

    render(
      <SwitchAccountDialog onConfirm={onConfirm} onCancel={onCancel} />,
    );

    expect(screen.getByTestId("switch-account-dialog")).toBeInTheDocument();
    expect(
      screen.getByText(/already signed in as another account/i),
    ).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("confirms only when the switch button is pressed", async () => {
    const onConfirm = vi.fn(async () => undefined);
    const onCancel = vi.fn(async () => undefined);

    render(
      <SwitchAccountDialog onConfirm={onConfirm} onCancel={onCancel} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /switch account/i }));

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("cancels back to the existing account", () => {
    const onConfirm = vi.fn(async () => undefined);
    const onCancel = vi.fn(async () => undefined);

    render(
      <SwitchAccountDialog onConfirm={onConfirm} onCancel={onCancel} />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /keep current account/i }),
    );

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
