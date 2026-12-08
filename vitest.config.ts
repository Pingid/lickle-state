import { defineConfig } from 'vitest/config'

// solid-js resolves to its non-reactive server build under the `node`
// condition; the Solid binding tests need the browser (client) build.
export default defineConfig({
  resolve: { conditions: ['browser', 'development'] },
  ssr: { resolve: { conditions: ['browser', 'development'] } },
  test: { include: ['src/**/*.test.ts'] },
})
