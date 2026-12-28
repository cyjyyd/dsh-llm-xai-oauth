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
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const PRIOR_RELEASES = [
  '0.2.1-rc.2', '0.2.1-rc.5',
  '0.2.2-rc.1', '0.2.2-rc.3', '0.2.2-rc.5',
  '0.3.0-rc.1', '0.3.0-rc.3', '0.3.0-rc.4',
]
const VERIFIED_RELEASES = [...PRIOR_RELEASES, '0.3.0-rc.5', '0.4.0-rc.1'].sort()
const RANGE = '>=0.2.1-rc.2 <0.2.2-0 || >=0.2.2-rc.1 <0.2.3-0 || >=0.3.0-rc.1 <0.3.1-0 || 0.4.0-rc.1'

test('manifest explicitly declares verified DSH 0.3.0-rc.5 and preserves all 8 prior releases', async () => {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const releases = manifest.dsh?.compatibility?.dshReleases ?? {}
  assert.equal(manifest.dsh?.compatibility?.dsh, RANGE)
  assert.equal(releases['0.3.0-rc.5'], 'compatible')
  assert.equal(releases['0.4.0-rc.1'], 'compatible')
  for (const version of PRIOR_RELEASES) assert.equal(releases[version], 'compatible', `${version} must stay declared`)
  assert.deepEqual(Object.keys(releases).sort(), VERIFIED_RELEASES)
  for (const dropped of ['0.1.5-rc.3', '0.2.0-rc.2', '0.2.1-rc.1', '0.2.2-alpha.3', '0.3.1-rc.1', '0.4.0-alpha.1', '0.4.0-rc.2', '0.4.0', '0.4.1']) {
    assert.equal(releases[dropped], undefined, `${dropped} must not be declared`)
    assert.equal(semver.satisfies(dropped, RANGE, { includePrerelease: true }), false, `${dropped} must stay out of range`)
  }
  assert.equal(semver.satisfies('0.3.0-rc.5', RANGE, { includePrerelease: true }), true)
  assert.equal(semver.satisfies('0.4.0-rc.1', RANGE, { includePrerelease: true }), true)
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
  for (const version of [...PRIOR_RELEASES, '0.3.0-rc.5', '0.4.0-rc.1', '0.3.0']) {
    assert.equal(gate(manifest, {}, version), undefined, `dsh ${version} must be admitted without exemption`)
  }
  for (const version of ['0.2.1-rc.1', '0.2.1-alpha.5', '0.2.2-alpha.3', '0.2.3-rc.1', '0.3.1-rc.1', '0.4.0-alpha.1', '0.4.0-rc.2', '0.4.0', '0.4.1']) {
    const issue = gate(manifest, {}, version)
    assert.notEqual(issue, undefined, `dsh ${version} must be rejected`)
    assert.equal(issue.exempted, false, `dsh ${version} must not be exempted`)
  }
  // The rc.5 declaration only advertises exact releases; alpha is never listed.
  assert.equal(manifest.dsh.compatibility.dshReleases['0.4.0-alpha.1'], undefined)
})

test('the installed devDependency Host family matches the CI matrix identity', async () => {
  const expectedHost = process.env.EXPECTED_DSH_VERSION ?? '0.3.0-rc.1'
  const expectedCordis = process.env.EXPECTED_DSH_VERSION === undefined || process.env.EXPECTED_DSH_VERSION === '0.3.0-rc.1' ? '4.2.0' : process.env.EXPECTED_DSH_VERSION === '0.4.0-rc.1' ? '4.3.0' : '4.2.1'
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
