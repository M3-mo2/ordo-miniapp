import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import ErrorPage, { ErrorScreen } from "@/app/error";
import Loading from "@/app/loading";
import NotFound from "@/app/not-found";

// The App Router replaces the page with `app/error.tsx` when a component below
// it throws. These tests mount the same fallback behind a small class boundary
// so the "throwing shell" path is real, not just a direct render of the copy.

class Boundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch() {}

  render() {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

function Shell({ children }: { children: ReactNode }) {
  return <main data-testid="chat-shell">{children}</main>;
}

function Throws({ error }: { error: unknown }): never {
  throw error;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("app error state", () => {
  it("renders the error screen when a component inside the shell throws", () => {
    const error = Object.assign(new Error("render failed"), {
      digest: "digest_123",
    });
    const reset = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => {});

    render(
      <Boundary fallback={<ErrorPage error={error} reset={reset} />}>
        <Shell>
          <Throws error={error} />
        </Shell>
      </Boundary>,
    );

    expect(screen.queryByTestId("chat-shell")).not.toBeInTheDocument();
    expect(screen.getByTestId("error-screen")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: /حدث خطأ/ }),
    ).toBeInTheDocument();
    expect(screen.getByText(/this page could not be displayed/i)).toBeVisible();
    expect(screen.getByText(/not lost/i)).toBeInTheDocument();

    const retry = screen.getByRole("button", { name: /إعادة المحاولة/ });
    expect(screen.getByText("digest_123")).toBeInTheDocument();
    fireEvent.click(retry);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("never renders error.message", () => {
    const secret = "sk_live_do_not_show";
    const error = new Error(`upstream rejected ${secret}`);

    render(<ErrorScreen error={error} reset={() => {}} />);

    expect(document.body.textContent).not.toContain(secret);
    expect(document.body.textContent).not.toContain("upstream rejected");
    // No digest on this error, so the reference line is omitted too.
    expect(screen.queryByTestId("error-digest")).not.toBeInTheDocument();
  });
});

describe("app not-found state", () => {
  it("renders and links back to /", () => {
    render(<NotFound />);

    expect(screen.getByTestId("not-found")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: /هذه الصفحة غير موجودة/ }),
    ).toBeInTheDocument();
    expect(screen.getByText(/this page does not exist/i)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: /العودة إلى الرئيسية/ }),
    ).toHaveAttribute("href", "/");
  });
});

describe("app loading state", () => {
  it("renders a dark placeholder with a readable label", () => {
    render(<Loading />);

    expect(screen.getByTestId("app-loading")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.getByText(/جارٍ التحميل/)).toBeInTheDocument();
    expect(screen.getByTestId("app-loading")).toHaveClass("bg-background");
  });
});
