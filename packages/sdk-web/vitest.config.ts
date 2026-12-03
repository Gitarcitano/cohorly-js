import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    // Clears the identity cookie between tests: since the default persistence
    // is "localStorage+cookie", `localStorage.clear()` alone would let one
    // test's distinct_id bleed into the next through `cohorly_id`.
    setupFiles: ["./test/setup.ts"],
  },
});
