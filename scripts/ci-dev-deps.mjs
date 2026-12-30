#!/usr/bin/env node
/**
 * Overlay the candidate's rc.1 devDependencies with a pinned exact DSH family
 * for one CI strict-host leg, without editing package.json or package-lock.
 *
 * Usage: node scripts/ci-dev-deps.mjs --version <0.3.0-rc.4|0.3.0-rc.5|0.4.0-rc.1|0.4.0-rc.2>
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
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
const VERSIONS = new Set(['0.3.0-rc.1', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0-rc.2'])
const args = process.argv.slice(2)
const idx = args.indexOf('--version')
const version = idx === -1 ? '0.3.0-rc.1' : args[idx + 1]
if (!VERSIONS.has(version)) { console.error(`unsupported dev-dependency Host version: ${version}`); process.exit(2) }
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const pkgPath = join(REPO_ROOT, 'package.json')
const lockPath = join(REPO_ROOT, 'package-lock.json')
const beforePkg = sha(pkgPath)
const beforeLock = sha(lockPath)
const isRc040 = version === '0.4.0-rc.1' || version === '0.4.0-rc.2'
const cordisVersion = version === '0.3.0-rc.1' ? '4.2.0' : isRc040 ? '4.3.0' : '4.2.1'
const RC1_EXTRAS = [
  '@deepseek-ai/cordis-plugin-loader@1.3.0',
  '@deepseek-ai/cordis-plugin-group@1.3.0',
  '@deepseek-ai/cordis-plugin-include@1.3.0',
  '@deepseek-ai/cordis-plugin-timer@1.4.0',
  '@deepseek-ai/schemastery@3.21.0',
  '@deepseek-ai/cosmokit@1.11.0',
]
const rc1Extras = isRc040 ? RC1_EXTRAS : []
if (isRc040) rmSync(join(REPO_ROOT, 'node_modules', '@deepseek-ai'), { recursive: true, force: true })
const packages = [`@deepseek-ai/cordis@${cordisVersion}`, ...FAMILY.map(name => `${name}@${version}`), ...rc1Extras]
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
if (isRc040) {
  for (const [name, expected] of [
    ['@deepseek-ai/schemastery', '3.21.0'],
    ['@deepseek-ai/cosmokit', '1.11.0'],
    ['@deepseek-ai/cordis-plugin-loader', '1.3.0'],
    ['@deepseek-ai/cordis-plugin-group', '1.3.0'],
    ['@deepseek-ai/cordis-plugin-include', '1.3.0'],
    ['@deepseek-ai/cordis-plugin-timer', '1.4.0'],
  ]) {
    const installed = JSON.parse(readFileSync(require.resolve(`${name}/package.json`), 'utf8')).version
    if (installed !== expected) problems.push(`${name} ${installed} != ${expected}`)
  }
}
if (sha(pkgPath) !== beforePkg) problems.push('package.json changed')
if (sha(lockPath) !== beforeLock) problems.push('package-lock.json changed')
if (problems.length > 0) { console.error(JSON.stringify({ status: 'FAIL', version, problems }, null, 2)); process.exit(1) }
console.log(JSON.stringify({ status: 'PASS', version, cordisVersion, packages, packageJsonUnchanged: true, packageLockUnchanged: true }, null, 2))
