import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // Each file builds its own app on ephemeral ports; run files one at a time for clear logs.
    fileParallelism: false,
  },
});
