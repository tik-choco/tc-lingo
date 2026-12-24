import { createHash } from 'node:crypto'
import type { Plugin } from 'vite'

const headStart = /<head(?:\s[^>]*)?>(?:\s*<meta\s+charset\s*=[^>]+>)?/i

export function insertPolicy(html: string): string {
  const head = headStart.exec(html)
  if (!head) throw new Error('CSP requires an explicit <head> in index.html')

  // Browsers normalize line endings before hashing script text.
  const markup = html.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '')
  const hashes = new Set<string>()
  for (const [, attrs, text] of markup.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (/\ssrc\s*=/i.test(attrs)) continue
    hashes.add(`'sha256-${createHash('sha256').update(text).digest('base64')}'`)
  }
  const policy = [
    // mistlib and the agent-tools Noise handshake are WebAssembly. This does
    // not allow JavaScript eval; vite-agent-schemas.ts removes the need for it.
    ["script-src 'self' 'wasm-unsafe-eval'", ...hashes].join(' '),
    "object-src 'none'",
    "base-uri 'none'",
    // mistlib hashes storage blocks in a worker created from a Blob.
    'worker-src blob:',
  ].join('; ')
  const end = head.index + head[0].length
  return `${html.slice(0, end)}\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />${html.slice(end)}`
}

/** GitHub Pages cannot send response headers, so the policy ships as a <meta>
 * tag. Build only: the dev server relies on inline scripts. */
export function contentSecurityPolicy() {
  return {
    name: 'tc-lingo:csp',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml: { order: 'post', handler: insertPolicy },
  } satisfies Plugin
}
