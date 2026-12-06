import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { defineConfig, type UserConfig } from 'tsdown'

const require = createRequire(import.meta.url)

const PACKAGE_ID = '@transo/transo-sandbox-inspector'

/**
 * Shared browser platform modules seeded into window.__ModuleLoader__ by DSH.
 * These stay external so the plugin shares React, Cordis, and UI slot identities with the shell.
 */
const CLIENT_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
  '@deepseek-ai/dsh-client-connection',
  '@deepseek-ai/dsh-client-ui-sidebar-right',
  '@deepseek-ai/dsh-client-ui-theme',
] as const

const CSS_INLINE_PREFIX = '\0inspector-css:'
const CSS_INLINE_SUFFIX = '.mjs'

const inlineCssPlugin = {
  name: 'inspector-inline-css',
  resolveId(source: string, importer?: string) {
    if (!source.endsWith('.css?inline')) return null
    const bare = source.slice(0, -'?inline'.length)
    const resolved = bare.startsWith('.') && importer
      ? resolve(dirname(importer), bare)
      : require.resolve(bare)
    return `${CSS_INLINE_PREFIX}${resolved}${CSS_INLINE_SUFFIX}`
  },
  load(id: string) {
    if (!id.startsWith(CSS_INLINE_PREFIX) || !id.endsWith(CSS_INLINE_SUFFIX)) return null
    const filePath = id.slice(CSS_INLINE_PREFIX.length, -CSS_INLINE_SUFFIX.length)
    const css = readFileSync(filePath, 'utf8')
    return `export default ${JSON.stringify(css)};`
  },
}

const hostConfig: UserConfig = {
  name: `${PACKAGE_ID}/host`,
  entry: { index: 'src/host/index.ts' },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  sourcemap: true,
  deps: {
    neverBundle: [
      /^@deepseek-ai\/cordis(?:\/|$)/,
      /^@transo\/transo-ssh-worker(?:\/|$)/,
    ],
    alwaysBundle: [
      /^e2b(?:\/|$)/,
      /^zod(?:\/|$)/,
    ],
    onlyBundle: false,
  },
}

const clientConfig: UserConfig = {
  name: `${PACKAGE_ID}/client`,
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: ['cjs'],
  platform: 'browser',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  sourcemap: true,
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
  },
  plugins: [inlineCssPlugin],
  deps: {
    neverBundle: CLIENT_EXTERNALS.map(mod => new RegExp(`^${mod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|$)`)),
    alwaysBundle: [/^@xterm\//],
    onlyBundle: [/^@xterm\//],
  },
  outputOptions: {
    codeSplitting: false,
    entryFileNames: 'client.js',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_ID)}, factory: (require) => {`,
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    footer: 'return module.exports; } });',
  },
}

export default defineConfig([hostConfig, clientConfig])
