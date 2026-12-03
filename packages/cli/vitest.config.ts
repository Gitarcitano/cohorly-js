import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // The import tests push megabytes through gzip in process: tens of ms on
    // a quiet machine, but past vitest's 5 s default on a loaded CI host
    // (VEL-2387). A hang still fails, at this cap.
    testTimeout: 20_000,
  },
});
