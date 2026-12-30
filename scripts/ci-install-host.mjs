#!/usr/bin/env node
/**
 * Install the exact pinned @deepseek-ai/dsh Host tree for a CI strict-host leg.
 *
 * Usage: node scripts/ci-install-host.mjs --version <0.3.0-rc.4|0.3.0-rc.5|0.4.0-rc.1|0.4.0-rc.2> --dir <dir>
 *
 * The registry tarball is bound by the lock entry's sha512 integrity (which
 * npm verifies) and the installed Host package.json SHA-256 and family
 * versions. No Host file is modified. Install scripts are not run because
 * these legs only boot headless/web profiles without terminal tooling.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'

// Immutable published release archive pins kept as explicit historical records.
// The branch candidate gate must bind its own newly built pack SHA-256 below;
// these historical pins are never rewritten and never substituted for it.
export const PUBLISHED_ARCHIVE_PINS = {
  '0.6.1': {
    version: '0.6.1',
    sha1: '4e301cfd07a4c1bc6f8f089f6bbd4575086de03d',
    sha256: 'b3da272626758d85d8fcfd35a3737278726cff602256fdd2511a2af12696b9a0',
    integrity: 'sha512-66ksvLaqqYd9K4w6mSztlS5oJZdjp/KM/JsJFmQZVqGYvjp8R7DkktoQ6Qb8bU4OE2wlF1iV4SwqsJc/LuJydA==',
    files: 75,
    bytes: 148311,
    licenseSha256: '3604cc73ccb1f5f316f94df35fef7adb4b4f8b73faa94071f18368139a474101',
    verification: 'registry.npmjs.org tarball SHA-256/SRI/fileCount/bytes and LICENSE verified immutable; version 0.6.1',
  },
}

export const HOST_PINS = {
  '0.3.0-rc.4': {
    sha1: 'd8f8a28fb7d7534d44f9ef921933a0e2c9f68b28',
    integrity: 'sha512-oFCpk2UMNSwwVECCq7HIbOD7zwg7z9CXkaDKXhUd00AdsE7fG6WFd4P32AN+qmO+uwvloK5QqHMReu1823p37Q==',
    pkgSha256: 'ba5e70851398da971e5ab454c2d104abaa487890cee60af0ea29ff7e295c9181',
  },
  '0.3.0-rc.5': {
    sha1: '53759ab96cf5b5e14112cf0b37bb887a01b6ba3b',
    integrity: 'sha512-EhmlJGikusfAdsk1JNXL6xZB56KL534ABYAzPFAX+/iRoiJuWrFE1ODtIp3goasOMCK6bVOShf0CNhHvO3K85g==',
    pkgSha256: 'fe1647c581a684e0ed0ae5b7ac223965cf57720957a98107286a88c3d83a6399',
  },
  '0.4.0-rc.1': {
    sha1: '2475e5f02b71d56bdaa28451397114878433368e',
    integrity: 'sha512-Z255EeeCHrUA7b/4Wp2nR0NvlpqN/rG2Yd3Axci4/7ddnvGd/gsjLcnGjVSIEDp07eav5ZRci3g16hSOmHbJfQ==',
    pkgSha256: 'fdcd0d4f848f3e881926104cfafecf4a818fdff482eb9a8ac1bcbfaef5d5c5e8',
  },
  '0.4.0-rc.2': {
    sha1: 'cba542cd39ccc41c36def240825557eb2bed5e31',
    integrity: 'sha512-n5YMXGD3N7V6EtogLmrHo7zGZvLMU6NbLnDn5yFBEaZAyGocSGbWIiLa/Yr0mksP9BAbniGJtEMszHIwIQPNyg==',
    pkgSha256: 'd2265df79a667dcbc1a30f8ad529578636c6bd5a48b53c4d36254fda4cdbb0c5',
  },
}
const SHA = file => createHash('sha256').update(readFileSync(file)).digest('hex')
function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key.startsWith('--')) { out[key.slice(2)] = argv[i + 1]; i += 1 }
  }
  return out
}
function isWin() { return process.platform === 'win32' }
function npm(args, options = {}) {
  const result = spawnSync('npm', args, { stdio: 'inherit', shell: isWin(), ...options })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} exited ${result.status}`)
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const version = args.version
  const pin = HOST_PINS[version]
  if (!pin) { console.error(`unsupported Host version: ${version}`); process.exit(2) }
  const dir = resolve(args.dir ?? '.ci-host')
  const dshPkg = join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
  const lockPath = join(dir, 'package-lock.json')
  let reused = false
  if (existsSync(dshPkg) && existsSync(lockPath)) {
    try {
      const pkg = JSON.parse(readFileSync(dshPkg, 'utf8'))
      const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
      const entry = lock.packages?.['node_modules/@deepseek-ai/dsh']
      if (pkg.version === version && SHA(dshPkg) === pin.pkgSha256 && entry?.integrity === pin.integrity) reused = true
    } catch { /* reinstall */ }
  }
  if (!reused) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
      name: `oauth-strict-host-${version.replace(/[^0-9a-z]+/giu, '-')}`,
      private: true,
      dependencies: { '@deepseek-ai/dsh': version },
    }, null, 2)}\n`)
    npm(['install', '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: dir })
  }
  if (!existsSync(dshPkg)) throw new Error(`missing ${dshPkg}`)
  const installedPkg = JSON.parse(readFileSync(dshPkg, 'utf8'))
  const pkgSha = SHA(dshPkg)
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  const entry = lock.packages?.['node_modules/@deepseek-ai/dsh']
  const problems = []
  if (installedPkg.version !== version) problems.push(`version ${installedPkg.version} != ${version}`)
  if (pkgSha !== pin.pkgSha256) problems.push(`package.json sha256 ${pkgSha} != ${pin.pkgSha256}`)
  if (entry?.integrity !== pin.integrity) problems.push(`lock integrity ${entry?.integrity} != ${pin.integrity}`)
  if (entry?.version !== version) problems.push(`lock version ${entry?.version} != ${version}`)
  if (problems.length > 0) { console.error(JSON.stringify({ status: 'FAIL', version, dir, problems }, null, 2)); process.exit(1) }
  console.log(JSON.stringify({ status: 'PASS', version, dir, reused, rootIntegrity: pin.integrity, rootSha1: pin.sha1, packageJsonSha256: pkgSha }, null, 2))
}
let isMain = false
try { isMain = realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]) } catch { isMain = false }
if (isMain) main()
