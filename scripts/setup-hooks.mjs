import { chmodSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const gitDir = resolve(root, '.git')
const preCommitHook = resolve(root, '.githooks/pre-commit')

// Skip silently when installed as a package tarball outside a git checkout.
if (!existsSync(gitDir) || !existsSync(preCommitHook)) {
  process.exit(0)
}

try {
  chmodSync(preCommitHook, 0o755)
} catch {
  // Best-effort on platforms without POSIX modes.
}

const result = spawnSync('git', ['config', 'core.hooksPath', '.githooks'], {
  cwd: root,
  stdio: 'inherit',
})

if (result.status !== 0) {
  console.warn('[setup-hooks] Failed to configure git core.hooksPath=.githooks')
}
