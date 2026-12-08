import { existsSync, readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const isPreCommit = process.argv.includes('--pre-commit')

const errors = []

function fail(message) {
  errors.push(message)
}

function readJson(relPath) {
  const fullPath = resolve(root, relPath)
  if (!existsSync(fullPath)) {
    fail(`Missing required file: ${relPath}`)
    return null
  }
  try {
    return JSON.parse(readFileSync(fullPath, 'utf8'))
  } catch (error) {
    fail(`Invalid JSON in ${relPath}: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

function parseSemver(version) {
  if (typeof version !== 'string') return null
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i]
  }
  return 0
}

function runGit(args) {
  return spawnSync('git', args, { cwd: root, encoding: 'utf8' })
}

function resolveExportTarget(entry) {
  if (typeof entry === 'string') return entry
  if (entry && typeof entry === 'object' && typeof entry.default === 'string') return entry.default
  return null
}

const pkg = readJson('package.json')
if (pkg) {
  // 1. Open-source requirement
  if (pkg.private === true) {
    fail('Open-source requirement: package.json must NOT set "private": true.')
  }
  if (typeof pkg.license !== 'string' || pkg.license.trim() === '' || pkg.license.toUpperCase() === 'UNLICENSED') {
    fail('Open-source requirement: package.json must declare an open-source "license" (e.g. "MIT").')
  }
  const licensePath = resolve(root, 'LICENSE')
  if (!existsSync(licensePath) || statSync(licensePath).size === 0) {
    fail('Open-source requirement: root LICENSE file is required and must be non-empty.')
  }

  // 2. pnpm, unified build, and Git-install safety requirements
  if (typeof pkg.packageManager !== 'string' || !pkg.packageManager.startsWith('pnpm@')) {
    fail('Package manager requirement: package.json must declare "packageManager": "pnpm@<version>".')
  }
  if (typeof pkg.scripts?.build !== 'string' || pkg.scripts.build.trim() === '') {
    fail('Build requirement: package.json must define "scripts.build" runnable via `pnpm build`.')
  }
  for (const forbiddenHook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'prepublish']) {
    if (pkg.scripts?.[forbiddenHook] !== undefined) {
      fail(
        `Git-install requirement: package.json must NOT define lifecycle script "${forbiddenHook}" ` +
        '(it forces pnpm to run install/prepare during DSH plugin installation). Use "hooks": "node scripts/setup-hooks.mjs" instead.',
      )
    }
  }
  for (const depField of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
    const deps = pkg[depField]
    if (deps && typeof deps === 'object') {
      for (const [depName, spec] of Object.entries(deps)) {
        if (typeof spec === 'string' && spec.startsWith('workspace:')) {
          fail(`Git-install requirement: ${depField}["${depName}"] must not use "${spec}" in a published Git plugin.`)
        }
      }
    }
  }
  for (const forbiddenLock of ['package-lock.json', 'yarn.lock', 'bun.lockb', 'bun.lock']) {
    if (existsSync(resolve(root, forbiddenLock))) {
      fail(`Package manager requirement: remove ${forbiddenLock} and use pnpm (pnpm-lock.yaml) only.`)
    }
  }

  // 3. Strict stable SemVer requirement (>= 0.1.0)
  const parsedVersion = parseSemver(pkg.version)
  if (!parsedVersion) {
    fail(`Version requirement: package.json version "${pkg.version}" must be a stable SemVer (X.Y.Z, no prerelease suffix).`)
  } else if (compareSemver(parsedVersion, [0, 1, 0]) < 0) {
    fail(`Version requirement: package.json version "${pkg.version}" must be >= 0.1.0.`)
  }

  // 4. Entry points & DSH bundle declaration
  if (pkg.main !== 'lib/index.js') {
    fail(`Entry requirement: package.json "main" must be "lib/index.js" (found: ${JSON.stringify(pkg.main)}).`)
  }
  const rootExport = resolveExportTarget(pkg.exports?.['.'])
  if (rootExport !== './lib/index.js') {
    fail(`Entry requirement: package.json exports["."] must target "./lib/index.js" (found: ${JSON.stringify(rootExport)}).`)
  }
  const patchPath = pkg.dsh?.bundle?.patch
  if (typeof patchPath !== 'string' || patchPath.trim() === '') {
    fail('DSH bundle requirement: package.json must declare "dsh.bundle.patch" (e.g. "./cordis.patch.yml").')
  } else if (!existsSync(resolve(root, patchPath))) {
    fail(`DSH bundle requirement: declared patch file "${patchPath}" does not exist.`)
  }

  // 5. Prebuilt artifacts under lib/
  const indexArtifact = resolve(root, 'lib/index.js')
  if (!existsSync(indexArtifact) || statSync(indexArtifact).size === 0) {
    fail('Build artifact requirement: lib/index.js is missing or empty. Run `pnpm build` first.')
  }
  const clientExport = resolveExportTarget(pkg.exports?.['./client'])
  if (clientExport) {
    const clientArtifact = resolve(root, clientExport)
    if (!existsSync(clientArtifact) || statSync(clientArtifact).size === 0) {
      fail(`Build artifact requirement: declared client export "${clientExport}" is missing or empty. Run \`pnpm build\` first.`)
    }
  }

  // 6. Metadata files
  for (const localeFile of ['locale/en.json', 'locale/zh.json']) {
    const locale = readJson(localeFile)
    if (locale) {
      if (typeof locale.meta?.title !== 'string' || locale.meta.title.trim() === '') {
        fail(`${localeFile}: missing non-empty "meta.title".`)
      }
      if (typeof locale.meta?.description !== 'string' || locale.meta.description.trim() === '') {
        fail(`${localeFile}: missing non-empty "meta.description".`)
      }
    }
  }
  const iconPath = resolve(root, 'icon.svg')
  if (!existsSync(iconPath)) {
    fail('Catalog requirement: root icon.svg is missing.')
  } else if (statSync(iconPath).size > 32768) {
    fail('Catalog requirement: icon.svg must be <= 32 KiB.')
  }
  if (!existsSync(resolve(root, 'AGENTS.md'))) {
    fail('Governance requirement: root AGENTS.md is missing.')
  }

  // 7. Git-specific checks
  if (existsSync(resolve(root, '.git'))) {
    const ignoreCheck = runGit(['check-ignore', '-q', 'lib/index.js'])
    if (ignoreCheck.status === 0) {
      fail('Git requirement: lib/index.js is ignored by .gitignore. Never ignore lib/.')
    }

    // Enforce strict version bump on pre-commit whenever HEAD exists and releasable files are staged.
    if (isPreCommit && parsedVersion) {
      const hasHead = runGit(['rev-parse', '--verify', 'HEAD']).status === 0
      if (hasHead) {
        const stagedFilesResult = runGit(['diff', '--cached', '--name-only'])
        const stagedFiles = stagedFilesResult.stdout
          .split('\n')
          .map(line => line.trim())
          .filter(Boolean)

        const touchesReleasableFile = stagedFiles.some(file =>
          file.startsWith('src/') ||
          file.startsWith('lib/') ||
          file.startsWith('skills/') ||
          file.startsWith('locale/') ||
          file === 'cordis.patch.yml' ||
          file === 'icon.svg' ||
          file === 'tsdown.config.ts',
        )

        if (touchesReleasableFile) {
          const headPkgResult = runGit(['show', 'HEAD:package.json'])
          const stagedPkgResult = runGit(['show', ':package.json'])
          if (headPkgResult.status === 0 && stagedPkgResult.status === 0) {
            const headPkg = JSON.parse(headPkgResult.stdout)
            const stagedPkg = JSON.parse(stagedPkgResult.stdout)
            const headVer = parseSemver(headPkg.version)
            const stagedVer = parseSemver(stagedPkg.version)
            if (!stagedVer) {
              fail(`Version requirement: staged package.json version "${stagedPkg.version}" must be stable SemVer (X.Y.Z).`)
            } else if (headVer && compareSemver(stagedVer, headVer) <= 0) {
              fail(
                `Version bump required: staged releasable changes detected, but package.json version (${stagedPkg.version}) ` +
                `was not bumped above HEAD (${headPkg.version}). Bump version (default +0.0.1 or a higher X.Y.Z) and stage package.json.`,
              )
            }
          }
        }
      }
    }
  }
}

if (errors.length > 0) {
  console.error('Plugin verification failed:')
  for (const error of errors) {
    console.error(`  - ${error}`)
  }
  process.exit(1)
}

console.log(`Plugin verification passed (${pkg.name}@${pkg.version}).`)
