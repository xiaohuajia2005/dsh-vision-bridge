#!/usr/bin/env node
/**
 * Deterministic packer for @local/dsh-vision-bridge.
 *
 * `npm pack` is unusable on this machine: PowerShell blocks `npm.ps1` under the
 * default execution policy, and a naive `tar -czf` ignores the `files`
 * whitelist, which is how `docs/ACCEPTANCE.md` leaked into 0.2.0.
 *
 * This script therefore:
 *   1. runs the test suite and aborts on any failure,
 *   2. stages *only* the whitelisted files plus package.json into a scratch
 *      `package/` directory (the prefix npm expects for an installable tarball),
 *   3. builds the tgz with a relative working directory (GNU tar reads a bare
 *      `C:` in an absolute Windows path as a remote host spec),
 *   4. re-reads the archive's own listing and byte-compares every entry with its
 *      source file,
 *   5. prints the SHA-256.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const shortName = manifest.name.split('/').pop()
const output = join(ROOT, `${shortName}-${manifest.version}.tgz`)

const die = (message) => {
  console.error(`pack: ${message}`)
  process.exit(1)
}

/** Run a command in `cwd`; returns the result and surfaces stderr on failure. */
const run = (command, args, cwd, options = {}) => {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', ...options })
  if (result.error) die(`${command} could not start: ${result.error.message}`)
  if (result.status !== 0) {
    die(`${command} ${args.join(' ')} exited ${result.status}: ${(result.stderr ?? '').trim()}`)
  }
  return result
}

// 1. Tests are a gate, not a suggestion.
console.log('pack: running tests')
run(process.execPath, ['--test', 'tests/contract.test.mjs', 'tests/protocol.test.mjs'], ROOT, {
  stdio: 'inherit',
})

// 2. Stage the whitelist. package.json is always part of an npm tarball.
const entries = ['package.json', ...manifest.files]
for (const entry of entries) {
  try {
    statSync(join(ROOT, entry))
  } catch {
    die(`whitelisted file is missing: ${entry}`)
  }
}

const work = mkdtempSync(join(tmpdir(), 'vision-bridge-pack-'))

try {
  for (const entry of entries) {
    const target = join(work, 'package', entry)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(ROOT, entry), target)
  }

  // 3. Build. Every path here is relative to `work`, so no drive letter reaches tar.
  const archive = join(work, 'archive.tgz')
  run('tar', ['-czf', 'archive.tgz', 'package'], work)

  // 4. Verify against the archive itself, not against our intent.
  const listing = run('tar', ['-tzf', 'archive.tgz'], work)
  const listed = listing.stdout.split('\n').map((line) => line.trim()).filter(Boolean)
  const found = listed.filter((path) => !path.endsWith('/'))
  const directories = listed.filter((path) => path.endsWith('/'))
  const expected = entries.map((entry) => `package/${entry}`).sort()

  const outside = found.filter((path) => !path.startsWith('package/'))
  if (outside.length > 0) die(`archive holds entries outside package/: ${outside.join(', ')}`)

  const strayDir = directories.filter(
    (dir) => !expected.some((path) => path.startsWith(dir)),
  )
  if (strayDir.length > 0) die(`archive holds empty directories: ${strayDir.join(', ')}`)

  const missing = expected.filter((path) => !found.includes(path))
  const extra = found.filter((path) => !expected.includes(path))
  if (missing.length > 0) die(`archive is missing: ${missing.join(', ')}`)
  if (extra.length > 0) die(`archive holds undeclared files: ${extra.join(', ')}`)

  mkdirSync(join(work, 'extract'))
  run('tar', ['-xzf', 'archive.tgz', '-C', 'extract'], work)

  for (const entry of entries) {
    const packed = readFileSync(join(work, 'extract', 'package', entry))
    const source = readFileSync(join(ROOT, entry))
    if (!packed.equals(source)) die(`content differs: ${entry}`)
  }

  copyFileSync(archive, output)

  const bytes = statSync(output).size
  const sha256 = createHash('sha256').update(readFileSync(output)).digest('hex')

  console.log('')
  console.log(`pack: ${output}`)
  console.log(`pack: ${entries.length} files, ${bytes} bytes`)
  console.log(`pack: listing matches the whitelist, ${entries.length}/${entries.length} files byte-identical`)
  console.log(`SHA-256: ${sha256}`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
