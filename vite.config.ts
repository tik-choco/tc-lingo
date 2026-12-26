import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import preact from '@preact/preset-vite'
import { precompileAgentSchemas } from './vite-agent-schemas.ts'
import { contentSecurityPolicy } from './vite-csp.ts'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // The mist engine normally comes from npm (@tik-choco/mistlib). Point
  // MISTLIB_LOCAL at a local `wasm-pack build` output (mistlib-dev's
  // mistlib-wasm/pkg) in .env to run against an engine you're editing.
  //
  // An alias rather than an npm install so switching leaves package.json and
  // the lockfile untouched — there's nothing to remember to revert. The
  // trade-off: this only redirects Vite (dev, build, and vitest, which reads
  // this same config). `tsc` keeps reading types from node_modules, so if the
  // engine's API itself changed, install the local build instead:
  //   npm i "@tik-choco/mistlib@file:../mistlib-dev/mistlib-wasm/pkg"
  //
  // '' as the prefix: loadEnv only exposes VITE_-prefixed keys by default, and
  // MISTLIB_LOCAL is build-time config that must never reach client code.
  const localEngine = loadEnv(mode, process.cwd(), '').MISTLIB_LOCAL
  const alias: Record<string, string> = {}
  // A file: dependency is a linked package outside the app root during
  // development. Allow its own assets (including the SDK's Noise wasm).
  const mcpRoot = path.resolve(path.dirname(fileURLToPath(import.meta.resolve('@tik-choco/mistlib-mcp'))), '..')
  let localEnginePath: string | undefined
  if (localEngine) {
    localEnginePath = path.resolve(process.cwd(), localEngine)
    alias['@tik-choco/mistlib'] = localEnginePath
    console.log(`vite: using local mist engine at ${localEnginePath}`)
  }

  return {
    base: process.env.VITE_BASE_PATH || '/',
    plugins: [preact(), precompileAgentSchemas(), contentSecurityPolicy()],
    // mistseed/node also references a web wrapper via its unused ensureNode().
    // Keep the app's wrapper and WASM engine as the only pair in the build.
    resolve: { alias, dedupe: ['preact', '@tik-choco/mistlib-web'] },
    optimizeDeps: { exclude: ['@tik-choco/mistlib', '@tik-choco/mistlib-web'] },
    define: { __MISTLIB_SOURCE__: JSON.stringify(localEngine ? 'local' : 'registry') },
    // The dev server refuses to serve files outside the project root
    // (server.fs.allow) — and the local engine lives outside it. Widen the
    // allow list to exactly the aliased pkg dir (plus the project root) only
    // while MISTLIB_LOCAL is active; the production build is unaffected.
    server: {
      fs: {
        allow: [process.cwd(), mcpRoot, ...(localEnginePath ? [localEnginePath] : [])],
      },
    },
  }
})
