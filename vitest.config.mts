import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 60_000,
    // stack.test.ts の beforeAll で esbuild バンドル + synth が走るため
    hookTimeout: 120_000,
  },
});
