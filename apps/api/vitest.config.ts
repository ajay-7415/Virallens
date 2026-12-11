import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    env: { NODE_ENV: "test", AI_PROVIDER: "fake" },
    testTimeout: 30_000,
    include: ["src/**/*.test.ts"],
  },
});
