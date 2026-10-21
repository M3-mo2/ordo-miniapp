import { expect, test } from "vitest";
import { render, screen } from "@testing-library/react";
import { cn } from "@/lib/utils";

// A trivial component — this test exists only to prove the harness works:
// jsdom environment, React rendering, the `@/*` alias (via `@/lib/utils`)
// and jest-dom matchers.
function Greeting() {
  return <p className={cn("text-foreground")}>Hello, Ordo</p>;
}

test("renders a trivial component", () => {
  render(<Greeting />);
  expect(screen.getByText("Hello, Ordo")).toBeInTheDocument();
});
