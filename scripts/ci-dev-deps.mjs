#!/usr/bin/env node
/**
 * Overlay the candidate's rc.1 devDependencies with a pinned exact DSH family
 * for one CI strict-host leg, without editing package.json or package-lock.
 *
 * Usage: node scripts/ci-dev-deps.mjs --version <0.3.0-rc.4|0.3.0-rc.5>
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FAMILY = [
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh-attachment',
  '@deepseek-ai/dsh-launch-environment',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-settings',
  '@deepseek-ai/dsh-timeout',
]
const VERSIONS = new Set(['0.3.0-rc.1', '0.3.0-rc.4', '0.3.0-rc.5'])
const args = process.argv.slice(2)
const idx = args.indexOf('--version')
const version = idx === -1 ? '0.3.0-rc.1' : args[idx + 1]
if (!VERSIONS.has(version)) { console.error(`unsupported dev-dependency Host version: ${version}`); process.exit(2) }
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const pkgPath = join(REPO_ROOT, 'package.json')
const lockPath = join(REPO_ROOT, 'package-lock.json')
const beforePkg = sha(pkgPath)
const beforeLock = sha(lockPath)
const cordisVersion = version === '0.3.0-rc.1' ? '4.2.0' : '4.2.1'
const packages = [`@deepseek-ai/cordis@${cordisVersion}`, ...FAMILY.map(name => `${name}@${version}`)]
const result = spawnSync('npm', ['install', '--no-save', '--no-audit', '--no-fund', '--package-lock=false', '--ignore-scripts', ...packages], {
  cwd: REPO_ROOT,
  stdio: 'inherit',
  shell: process.platform === 'win32',
})
if (result.error) throw result.error
if (result.status !== 0) throw new Error(`npm install overlay exited ${result.status}`)
const require = createRequire(join(REPO_ROOT, 'package.json'))
const problems = []
for (const name of FAMILY) {
  const p = require.resolve(`${name}/package.json`)
  const installed = JSON.parse(readFileSync(p, 'utf8')).version
  if (installed !== version) problems.push(`${name} ${installed} != ${version}`)
}
const cordisInstalled = JSON.parse(readFileSync(require.resolve('@deepseek-ai/cordis/package.json'), 'utf8')).version
if (cordisInstalled !== cordisVersion) problems.push(`@deepseek-ai/cordis ${cordisInstalled} != ${cordisVersion}`)
if (sha(pkgPath) !== beforePkg) problems.push('package.json changed')
if (sha(lockPath) !== beforeLock) problems.push('package-lock.json changed')
if (problems.length > 0) { console.error(JSON.stringify({ status: 'FAIL', version, problems }, null, 2)); process.exit(1) }
console.log(JSON.stringify({ status: 'PASS', version, cordisVersion, packages, packageJsonUnchanged: true, packageLockUnchanged: true }, null, 2))
