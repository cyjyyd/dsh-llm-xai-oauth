import './isolate.mjs'
/**
 * OAUTH-060-STABLE-FREEZE-01 — explicit DSH 0.3.0-rc.5 release declaration.
 *
 * Offline only. Pins the declaration contract for rc.5 while preserving every
 * previously verified release and the existing refusals. The real rc.4/rc.5
 * Host gates and packed-Host smoke run in the dedicated CI strict-host legs
 * (scripts/ci-strict-host.mjs) with the actual installed Host packages.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'
import {
  HOST_PINS,
  PRIOR_CANDIDATE_ARCHIVE_PINS,
  PUBLISHED_ARCHIVE_PINS,
  historicalCandidatePinProblem,
} from '../scripts/ci-install-host.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const PRIOR_RELEASES = [
  '0.2.1-rc.2', '0.2.1-rc.5',
  '0.2.2-rc.1', '0.2.2-rc.3', '0.2.2-rc.5',
  '0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4',
]
const VERIFIED_RELEASES = [...PRIOR_RELEASES, '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0-rc.2'].sort()
const RANGE = '>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0 || >=0.3.0-rc.1 <0.3.1-0 || 0.4.0-rc.1 || 0.4.0-rc.2'

test('manifest explicitly declares verified DSH 0.3.0-rc.5 and preserves all 8 prior releases', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const releases = manifest.dsh?.compatibility?.dshReleases ?? {}
  assert.equal(manifest.dsh?.compatibility?.dsh, RANGE)
  assert.equal(releases['0.3.0-rc.5'], 'compatible')
  assert.equal(releases['0.4.0-rc.1'], 'compatible')
  assert.equal(releases['0.4.0-rc.2'], 'compatible')
  for (const version of PRIOR_RELEASES) assert.equal(releases[version], 'compatible', `${version} must stay declared`)
  assert.deepEqual(Object.keys(releases).sort(), VERIFIED_RELEASES)
  for (const dropped of ['0.1.5-rc.3', '0.2.0-rc.2', '0.2.1-rc.1', '0.2.2-alpha.3', '0.3.1-rc.1', '0.4.0-alpha.1', '0.4.0', '0.4.1']) {
    assert.equal(releases[dropped], undefined, `${dropped} must not be declared`)
    assert.equal(semver.satisfies(dropped, RANGE, { includePrerelease: true }), false, `${dropped} must stay out of range`)
  }
  assert.equal(semver.satisfies('0.3.0-rc.5', RANGE, { includePrerelease: true }), true)
  assert.equal(semver.satisfies('0.4.0-rc.1', RANGE, { includePrerelease: true }), true)
  assert.equal(semver.satisfies('0.4.0-rc.2', RANGE, { includePrerelease: true }), true)
  assert.equal(manifest.peerDependencies?.['@deepseek-ai/cordis'], '^4.0.1')
  assert.equal(semver.satisfies('4.2.1', manifest.peerDependencies['@deepseek-ai/cordis']), true)
  assert.equal(semver.satisfies('4.3.0', manifest.peerDependencies['@deepseek-ai/cordis']), true)
  const dshPeers = Object.keys(manifest.peerDependencies ?? {}).filter(name => name.startsWith('@deepseek-ai/dsh-'))
  assert.deepEqual(dshPeers.sort(), [
    '@deepseek-ai/dsh-attachment',
    '@deepseek-ai/dsh-launch-environment',
    '@deepseek-ai/dsh-llm',
    '@deepseek-ai/dsh-settings',
    '@deepseek-ai/dsh-timeout',
  ])
  for (const name of dshPeers) assert.equal(manifest.peerDependencies[name], RANGE, `${name} must admit rc.5 and keep prior ranges`)
})

test('the installed dsh compatibility gate admits declared rc.5 with no exemption and still rejects unverified versions', async (t) => {
  let gate
  try {
    ;({ evaluatePluginCompatibility: gate } = await import('@deepseek-ai/dsh-app-boot'))
  } catch {
    t.skip('dsh-app-boot is not installed in this tree')
    return
  }
  if (typeof gate !== 'function') {
    t.skip('this dsh-app-boot does not export the compatibility gate')
    return
  }
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  for (const version of [...PRIOR_RELEASES, '0.3.0-rc.5', '0.4.0-rc.1', '0.4.0-rc.2', '0.3.0']) {
    assert.equal(gate(manifest, {}, version), undefined, `dsh ${version} must be admitted without exemption`)
  }
  for (const version of ['0.2.1-rc.1', '0.2.1-alpha.5', '0.2.2-alpha.3', '0.2.3-rc.1', '0.3.1-rc.1', '0.4.0-alpha.1', '0.4.0', '0.4.1']) {
    const issue = gate(manifest, {}, version)
    assert.notEqual(issue, undefined, `dsh ${version} must be rejected`)
    assert.equal(issue.exempted, false, `dsh ${version} must not be exempted`)
  }
  // The rc.5 declaration only advertises exact releases; alpha is never listed.
  assert.equal(manifest.dsh.compatibility.dshReleases['0.4.0-alpha.1'], undefined)
})

test('the installed devDependency Host family matches the CI matrix identity', async () => {
  const expectedHost = process.env.EXPECTED_DSH_VERSION ?? '0.3.0-rc.1'
  const expectedCordis = process.env.EXPECTED_DSH_VERSION === undefined || process.env.EXPECTED_DSH_VERSION === '0.3.0-rc.1' ? '4.2.0' : (process.env.EXPECTED_DSH_VERSION === '0.4.0-rc.1' || process.env.EXPECTED_DSH_VERSION === '0.4.0-rc.2') ? '4.3.0' : '4.2.1'
  const family = [
    'dsh-app-boot',
    'dsh-attachment',
    'dsh-launch-environment',
    'dsh-llm',
    'dsh-settings',
    'dsh-timeout',
  ]
  for (const name of family) {
    const pkg = JSON.parse(await readFile(join(root, 'node_modules', '@deepseek-ai', name, 'package.json'), 'utf8'))
    assert.equal(pkg.version, expectedHost, `${name} must be ${expectedHost}`)
  }
  const cordis = JSON.parse(await readFile(join(root, 'node_modules', '@deepseek-ai', 'cordis', 'package.json'), 'utf8'))
  assert.equal(cordis.version, expectedCordis)
})

test('pins retain the historical published 0.6.1 archive and add the exact 0.4.0-rc.2 Host', () => {
  assert.equal(
    PUBLISHED_ARCHIVE_PINS['0.6.1'].sha256,
    'b3da272626758d85d8fcfd35a3737278726cff602256fdd2511a2af12696b9a0',
    'the historical published 0.6.1 archive SHA-256 must stay recorded unchanged',
  )
  assert.equal(PUBLISHED_ARCHIVE_PINS['0.6.1'].files, 75)
  assert.equal(PUBLISHED_ARCHIVE_PINS['0.6.1'].bytes, 148311)
  assert.equal(
    PUBLISHED_ARCHIVE_PINS['0.6.1'].licenseSha256,
    '3604cc73ccb1f5f316f94df35fef7adb4b4f8b73faa94071f18368139a474101',
    'the historical published 0.6.1 MITNC-1.0 LICENSE digest must stay recorded unchanged',
  )
  assert.equal(
    PRIOR_CANDIDATE_ARCHIVE_PINS['0.6.2-pre-license'].sha256,
    'febf6eb3da726cfeeff775d27c882c6d1a3f16a923e63ad4d097e8fc5b298041',
    'the prior pre-license 0.6.2 candidate archive SHA-256 must stay recorded unchanged',
  )
  assert.equal(PRIOR_CANDIDATE_ARCHIVE_PINS['0.6.2-pre-license'].license, 'MITNC-1.0')
  assert.equal(
    PRIOR_CANDIDATE_ARCHIVE_PINS['0.6.2-pre-license'].licenseSha256,
    PUBLISHED_ARCHIVE_PINS['0.6.1'].licenseSha256,
  )
  assert.match(
    historicalCandidatePinProblem(PUBLISHED_ARCHIVE_PINS['0.6.1'].sha256, '0.6.2') ?? '',
    /historical published 0\.6\.1 archive/u,
  )
  assert.match(
    historicalCandidatePinProblem(PRIOR_CANDIDATE_ARCHIVE_PINS['0.6.2-pre-license'].sha256, '0.6.2') ?? '',
    /prior MITNC-1\.0 0\.6\.2 candidate archive/u,
  )
  assert.equal(historicalCandidatePinProblem('0'.repeat(64), '0.6.2'), null)
  assert.equal(
    HOST_PINS['0.4.0-rc.2'].pkgSha256,
    'd2265df79a667dcbc1a30f8ad529578636c6bd5a48b53c4d36254fda4cdbb0c5',
    'RC2 Host pin must bind the verified exact Host package.json',
  )
  assert.equal(
    HOST_PINS['0.4.0-rc.2'].integrity,
    'sha512-n5YMXGD3N7V6EtogLmrHo7zGZvLMU6NbLnDn5yFBEaZAyGocSGbWIiLa/Yr0mksP9BAbniGJtEMszHIwIQPNyg==',
  )
})

test('current LICENSE is the exact official MITNC-1.1 LF text and READMEs carry the MITNC-1.1 license section', async () => {
  const license = await readFile(join(root, 'LICENSE'))
  assert.equal(
    createHash('sha256').update(license).digest('hex'),
    'b3f6965611adca5d0259a542200cd12ecae6f49902a32ceea4d4e6ba01d2acdc',
    'LICENSE must be the exact MITNC-1.1 LF bytes with the project copyright line',
  )
  assert.equal(license.includes(0x0d), false, 'the checkout LICENSE must stay on LF bytes')
  const text = license.toString('utf8')
  assert.match(text, /^MIT \+ No Capture License \(MITNC-1\.1\)$/m, 'LICENSE must be MITNC-1.1')
  assert.match(text, /^SPDX-License-Identifier: LicenseRef-MITNC-1\.1$/m, 'LICENSE must carry the MITNC-1.1 SPDX id')
  assert.match(text, /^Copyright \(c\) 2026 cyjyyd$/m, 'LICENSE must keep the project copyright line')
  assert.doesNotMatch(text, /Copyright \(c\) 2026 The Shop/, 'LICENSE must replace the upstream copyright holder')
  const en = await readFile(join(root, 'README.md'), 'utf8')
  const zh = await readFile(join(root, 'README.zh.md'), 'utf8')
  for (const [name, readme] of [['README.md', en], ['README.zh.md', zh]]) {
    assert.match(readme, /MITNC-1\.1/u, `${name} must carry MITNC-1.1`)
    assert.match(readme, /MIT \+ No Capture/u, `${name} must describe MIT + No Capture`)
    assert.doesNotMatch(readme, /MIT \+ No Claude|No Claude（MITNC/u, `${name} must not describe the current license as MIT + No Claude`)
    assert.match(readme, /the-shop\/mitnc\/tree\/v1\.1/u, `${name} must link the MITNC-1.1 upstream guide`)
  }
})

test('workflow binds the active license-aligned candidate pin and keeps historical hashes explicit', async () => {
  const workflow = await readFile(join(root, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.ok(
    workflow.includes('--expected-plugin-sha256 7cad959e6cbeef6ee942069ea97c1df6a9acfe07d4de793e0b0fd59483cc21c6'),
    'the rc.1/rc.2 strict-host legs must bind the active license-aligned 0.6.2 pack SHA-256',
  )
  assert.ok(
    !workflow.includes('--expected-plugin-sha256 febf6eb3da726cfeeff775d27c882c6d1a3f16a923e63ad4d097e8fc5b298041'),
    'the prior pre-license 0.6.2 candidate hash must not remain the active pin',
  )
  assert.ok(
    workflow.includes('febf6eb3da726cfeeff775d27c882c6d1a3f16a923e63ad4d097e8fc5b298041'),
    'the workflow must keep the prior pre-license candidate hash as an explicit historical record',
  )
  assert.ok(
    workflow.includes('b3da272626758d85d8fcfd35a3737278726cff602256fdd2511a2af12696b9a0'),
    'the workflow must keep the published 0.6.1 hash as an explicit historical record',
  )
})
