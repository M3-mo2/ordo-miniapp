import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    setupFiles: ["./vitest.setup.ts"],
    // `.mjs` is included for the plain-Node scripts under `scripts/`
    // (e.g. `scripts/__tests__/rotate-domain.test.mjs`); app tests are `.ts(x)`.
    include: ["**/*.test.{ts,tsx,mjs}"],
  },
  resolve: {
    alias: {
      "@": rootDir,
    },
  },
});
