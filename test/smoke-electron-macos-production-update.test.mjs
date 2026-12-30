import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, writeFile, rm, realpath, mkdir, copyFile, readdir, lstat, symlink, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import * as runner from '../scripts/smoke-electron-macos-production-update.mjs';
import { captureMacTransitionProcesses, readMacTransitionProcesses } from '../scripts/smoke-electron-macos-sparkle-transition.mjs';
import { createProductionDistributionMetadata } from '../apps/electron/desktop-updater.js';
import { seedSignedReplacementNativeState, readSignedReplacementState,
  assertSignedReplacementContinuity } from '../scripts/smoke-electron-macos-replacement.mjs';
import * as currentIndex from '../src/local-unified-index.js';
import { openLocalUnifiedIndex } from '../src/local-unified-index.js';
import { ingestLocalUnifiedIndexIncrement } from '../src/local-unified-index-ingest.js';
import { extractRolloutUsage, rolloutContentQuarantineReason } from '../src/local-unified-index-extract.js';
import { inspectLocalOnboarding } from '../src/local-installation-diagnostics.js';
import { localCodexLogScanner } from '../src/local-node-runtime.js';
const hash = (b, algorithm = 'sha256', encoding = 'hex') => createHash(algorithm).update(b).digest(encoding);
const fixture = (target = 'darwin-arm64') => ({ schemaVersion: 'tibotattle-production-electron-update-intake-v1',
  target, sourceRevision: 'a'.repeat(40), buildNumber: '2026091106', version: '0.1.22', bundleVersion: '1029',
  dmgSha256: 'b'.repeat(64), asarSha256: 'c'.repeat(64), zipSha256: 'd'.repeat(64), feedSha256: 'e'.repeat(64),
  predecessorAsarSha256: 'f'.repeat(64), directory: '/tmp/qualified-production-update' });
test('only exact confirmed execute can run an installed production update', () => {
  assert.deepEqual(runner.parseProductionUpdateArguments(['--plan', '--intake', '/tmp/input.json']), { execute: false, intakePath: '/tmp/input.json' });
  assert.equal(runner.parseProductionUpdateArguments(['--execute', '--intake', '/tmp/input.json', '--confirm', 'RUN_DISPOSABLE_PRODUCTION_ELECTRON_UPDATE']).execute, true);
  for (const args of [[], ['--execute', '--intake', '/tmp/input.json'], ['--plan', '--intake', 'relative'],
    ['--plan', '--intake', '/tmp/input.json', '--confirm', 'RUN_DISPOSABLE_PRODUCTION_ELECTRON_UPDATE'],
    ['--execute', '--intake', '/tmp/input.json', '--confirm', 'yes']]) assert.throws(() => runner.parseProductionUpdateArguments(args));
});
test('both targets bind immutable 020 and explicit allocated successors to fixed stable transport', () => {
  for (const target of ['darwin-arm64', 'darwin-x64']) for (const [version, bundleVersion] of [['0.1.22', '1029'], ['0.1.23', '1030']]) {
    const input = runner.validateProductionUpdateIntake({ ...fixture(target), version, bundleVersion });
    assert.equal(input.predecessorDmgSha256, runner.ELECTRON_020_DMG[target]);
    assert.equal(input.feedUrl, 'https://updates.tibotattle.com/electron/stable/' + target + '/latest-mac.yml');
    assert.equal(input.predecessorUrl, 'https://github.com/adamallcock/tibotattle/releases/download/v0.1.20/TiboTattle-0.1.20-mac-' + input.architecture + '.dmg');
    assert.equal(input.zipFileName, 'TiboTattle-' + version + '-mac-' + input.architecture + '.zip');
    assert.equal(input.candidateUrl, 'https://github.com/adamallcock/tibotattle/releases/download/v' + version + '/TiboTattle-' + version + '-mac-' + input.architecture + '.dmg');
  }
  for (const key of Object.keys(fixture())) { const bad = fixture(); delete bad[key]; assert.throws(() => runner.validateProductionUpdateIntake(bad)); }
  for (const bad of [{ feedUrl: 'https://example.com' }, { feedScope: 'isolated_test_feed' }, { version: '0.1.21' }, { version: '0.1.23' },
    { bundleVersion: '2026091106' }, { sourceRevision: 'main' }, { buildNumber: 1029 }, { target: 'linux-x64' },
    { directory: 'relative' }, { predecessorAsarSha256: 'A'.repeat(64) }, { version: '9999.99.99', bundleVersion: '9999' },
    { version: '0.1.23', bundleVersion: '1030.0' }, { version: '0.1.18', bundleVersion: '1026' },
    { version: '0.1.17', bundleVersion: '1024' }, { version: ['0.1.23'], bundleVersion: '1030' },
    { version: '0.1.23', bundleVersion: 1030 }]) assert.throws(() => runner.validateProductionUpdateIntake({ ...fixture(), ...bad }));
});
const currentFixture = (target = 'darwin-arm64') => ({ ...fixture(target),
  schemaVersion: 'tibotattle-production-electron-update-intake-v2', version: '0.1.27',
  buildNumber: '2026100301', bundleVersion: '1035' });
const replacementFixture = (target = 'darwin-arm64') => ({ ...fixture(target),
  schemaVersion: 'tibotattle-production-electron-update-intake-v3', version: '0.1.28',
  buildNumber: '2026100901', bundleVersion: '1036' });
const terraFixture = (target = 'darwin-arm64') => ({ ...fixture(target),
  schemaVersion: 'tibotattle-production-electron-update-intake-v4', version: '0.1.29',
  buildNumber: '2026102601', bundleVersion: '1037' });
const modelSupportFixture = (target = 'darwin-arm64') => ({ ...fixture(target),
  schemaVersion: 'tibotattle-production-electron-update-intake-v5', version: '0.1.30',
  buildNumber: '2026112101', bundleVersion: '1038' });
const published030Asars = {
  'darwin-arm64': 'b8c0653faa15eeaa82f6bb9c9906b9823e627456cb6de4673d2dc320da923647',
  'darwin-x64': '16500b99ee4fe665cc7a972d8ef3de5ee4d7a3beeacf81f92063cdbc0f14f028',
};
const durableHistoryFixture = (target = 'darwin-arm64') => ({ ...fixture(target),
  schemaVersion: 'tibotattle-production-electron-update-intake-v6', version: '0.1.31',
  buildNumber: '2026112701', bundleVersion: '1039', predecessorAsarSha256: published030Asars[target] });
const published030 = { version: '0.1.30', sourceRevision: '0bb1fa31932a56adeb54d8abbb17118d2e1d434f',
  buildNumber: '2026112101', bundleVersion: '1038' };
const published031Asars = {
  'darwin-arm64': '1d099315ffc01c9d162020337fb42861a4552b302ce115ab26de03076c7d8df5',
  'darwin-x64': 'ce1d0b7ffd8f0cf42707adfbf0e4c073058bcb1adcbc7219b83109992dfc13ab',
};
const astraFixture = target => ({ ...fixture(target),
  schemaVersion: 'tibotattle-production-electron-update-intake-v7', version: '0.1.32',
  buildNumber: '2026121101', bundleVersion: '1040', predecessorAsarSha256: published031Asars[target] });
const published031 = { version: '0.1.31', sourceRevision: 'a8a650092ca371db9df54279b86c34b947636909',
  buildNumber: '2026112701', bundleVersion: '1039' };
const published032Asars = {
  'darwin-arm64': 'f46d49186bfeb5db976e0cd915ff3dd369e0a0ef62bfd4e2d6809ab56e2f40f5',
  'darwin-x64': '84e424d46d8ec8fa9b103c6c08d46fa845c5adda4c3ae7ff8da7ba969c8396cc',
};
const recoveryFixture = target => ({ ...fixture(target),
  schemaVersion: 'tibotattle-production-electron-update-intake-v8', version: '0.1.33',
  buildNumber: '2026122001', bundleVersion: '1041', predecessorAsarSha256: published032Asars[target] });
const published032 = { version: '0.1.32', sourceRevision: 'fc25629cf72ad9a2cd2f0a87f31c94a8befff2f5',
  buildNumber: '2026121101', bundleVersion: '1040' };
const published033Asars = {
  'darwin-arm64': 'ea434e463bd460d8bf685504c75f5024683a8521bd6a101729ce470a3b4498f3',
  'darwin-x64': 'c0407eddf2bcde26671a8f759f8f50eda0d16d4f041727a67775e8e8dbe2492b',
};
const catalogFixture = target => ({ ...fixture(target),
  schemaVersion: 'tibotattle-production-electron-update-intake-v9', version: '0.1.34',
  buildNumber: '2026122101', bundleVersion: '1042', predecessorAsarSha256: published033Asars[target] });
const published033 = { version: '0.1.33', sourceRevision: 'cf09da61432c54edae1a1a18afbc8e30f37d1d4c',
  buildNumber: '2026122001', bundleVersion: '1041' };
const published034Asars = {
  'darwin-arm64': '16c7c6fad5450dcb2d3fd88bf77c9d79eb5c7f9a4bf956e644092b70093a99de',
  'darwin-x64': 'cfeb3a3b1d2bc652f16a09b1096f7a48dd28a39cff370c233d171f9545547e4c',
};
const retainedFixture = target => ({ ...fixture(target),
  schemaVersion: 'tibotattle-production-electron-update-intake-v10', version: '0.1.35',
  buildNumber: '2026122701', bundleVersion: '1043', predecessorAsarSha256: published034Asars[target] });
const published034 = { version: '0.1.34', sourceRevision: '9ca2c1f9dece0bdf1331142ea352fb2ea57d6986',
  buildNumber: '2026122101', bundleVersion: '1042' };
const successorFixture = target => ({ ...fixture(target),
  schemaVersion: 'tibotattle-production-electron-update-intake-v11', version: '0.1.36',
  buildNumber: '2026122801', bundleVersion: '1044', predecessorAsarSha256: published034Asars[target] });
const published036Asars = {
  'darwin-arm64': '773de794d11286ab07b3ae5510fbadff1f93f568b021432d56cf74fdba9291b8',
  'darwin-x64': 'fdbf7e80795c84e0a426236d80569e3c4e0707cff9504455d1ff5200cef8df01',
};
const published036 = { version: '0.1.36', sourceRevision: '35de035ecf32eb98ed72db00599efc9c599d5e16',
  buildNumber: '2026122801', bundleVersion: '1044' };
const currentSuccessorFixture = target => ({ ...fixture(target),
  schemaVersion: 'tibotattle-production-electron-update-intake-v12', version: '0.1.37',
  buildNumber: '2026123001', bundleVersion: '1045', predecessorAsarSha256: published036Asars[target] });
for (const [predecessor, asars, manifestHash, makeIntake, previousIntake] of [
  [published030, published030Asars, '55e976ef04b8193530d6a33580b16ae0cf1f35ac12bb643054dfbbe9965d6cfe',
    durableHistoryFixture, modelSupportFixture],
  [published031, published031Asars, 'b3cbec0c09dcb1920022f801dfb27d5d0b24f163489666433f844a983a6ee402',
    astraFixture, durableHistoryFixture],
  [published032, published032Asars, '7253c882b48cb35d9ddf840dfd9800f09adeaf930332b998f53681ff2683efb1',
    recoveryFixture, astraFixture],
  [published033, published033Asars, 'cf52ccefbc10945cd31aa4d328cbbca361c4ec30107aa46f30e4c87523dff7a2',
    catalogFixture, recoveryFixture],
  [published034, published034Asars, '2b68322b113719c8a1cd36d7a9f53c0cceecc36990939a75fd04220d8380b96b',
    retainedFixture, catalogFixture],
  [published034, published034Asars, '2b68322b113719c8a1cd36d7a9f53c0cceecc36990939a75fd04220d8380b96b',
    successorFixture, catalogFixture],
  [published036, published036Asars, '653ddd3716923fdbbbafd7aa4cfb3f4fec09aaa7f08cfb7c898256a5a13458cd',
    currentSuccessorFixture, successorFixture],
]) test(`${makeIntake('darwin-arm64').schemaVersion} pins both immutable ${predecessor.version} DMGs and signed ASARs`, async () => {
  const bytes = await readFile(new URL(`./fixtures/releases/v${predecessor.version}/release-manifest.json`, import.meta.url));
  assert.equal(hash(bytes), manifestHash);
  const manifest = JSON.parse(bytes);
  assert.equal(manifest.commit, predecessor.sourceRevision);
  assert.equal(manifest.version, predecessor.version);
  for (const [index, target] of Object.keys(asars).entries()) {
    const identity = makeIntake(target);
    const input = runner.validateProductionUpdateIntake(identity);
    const artifact = manifest.artifacts.find(row => row.platform === 'macos' && row.architecture === input.architecture);
    assert.equal(input.predecessorDmgSha256, artifact.sha256);
    assert.equal(input.predecessorUrl, artifact.downloadUrl);
    assert.equal(input.feedUrl, runner.validateProductionUpdateIntake(previousIntake(target)).feedUrl);
    assert.equal(input.candidateUrl, `https://github.com/adamallcock/tibotattle/releases/download/v${identity.version}/TiboTattle-${identity.version}-mac-${input.architecture}.dmg`);
    const pkg = { name: 'app-usagemonitor', version: predecessor.version,
      tibotattleDistribution: createProductionDistributionMetadata({ ...predecessor, target }) };
    const plist = { CFBundleIdentifier: 'com.usagemonitor.local', CFBundleShortVersionString: predecessor.version,
      CFBundleVersion: predecessor.bundleVersion };
    assert.deepEqual(runner.validateProductionUpdatePredecessorMetadata(input, pkg, plist), pkg.tibotattleDistribution);
    for (const change of [{ schemaVersion: fixture().schemaVersion }, { schemaVersion: previousIntake(target).schemaVersion },
      { version: predecessor.version, bundleVersion: predecessor.bundleVersion }, { bundleVersion: predecessor.bundleVersion },
      { bundleVersion: identity.buildNumber }, { buildNumber: predecessor.buildNumber },
      { buildNumber: Number(identity.buildNumber) }, { predecessorAsarSha256: 'f'.repeat(64) },
      { predecessorAsarSha256: Object.values(asars)[1 - index] },
      { predecessorUrl: 'https://example.invalid' }, { feedUrl: 'https://example.invalid' }]) {
      assert.throws(() => runner.validateProductionUpdateIntake({ ...identity, ...change }));
    }
    for (const change of [{ sourceRevision: 'a'.repeat(40) }, { buildNumber: identity.buildNumber },
      { target: Object.keys(asars)[1 - index] }]) {
      const altered = structuredClone(pkg);
      Object.assign(altered.tibotattleDistribution, change);
      assert.throws(() => runner.validateProductionUpdatePredecessorMetadata(input, altered, plist));
    }
    assert.throws(() => runner.validateProductionUpdatePredecessorMetadata(input, pkg, { ...plist, CFBundleVersion: identity.bundleVersion }));
  }
});

const published029 = { version: '0.1.29', sourceRevision: '905d9f9682ef472671eb87281fb35ead38711561',
  buildNumber: '2026102601', bundleVersion: '1037' };
test('v5 admits the allocated 030 successor and binds both immutable 029 predecessor architectures', async () => {
  const bytes = await readFile(new URL('./fixtures/releases/v0.1.29/release-manifest.json', import.meta.url));
  assert.equal(hash(bytes), '731b1ffe5d1c5fa9a8e38c23c439d2f77327fa045b25cf31da955a6834da446c');
  const manifest = JSON.parse(bytes);
  assert.equal(manifest.commit, published029.sourceRevision);
  assert.equal(manifest.version, published029.version);
  for (const target of ['darwin-arm64', 'darwin-x64']) {
    const identity = modelSupportFixture(target);
    const input = runner.validateProductionUpdateIntake(identity);
    const artifact = manifest.artifacts.find(row => row.platform === 'macos' && row.architecture === input.architecture);
    assert.equal(input.predecessorDmgSha256, artifact.sha256);
    assert.equal(input.predecessorUrl, artifact.downloadUrl);
    assert.equal(input.feedUrl, runner.validateProductionUpdateIntake(terraFixture(target)).feedUrl);
    assert.equal(input.candidateUrl, `https://github.com/adamallcock/tibotattle/releases/download/v0.1.30/TiboTattle-0.1.30-mac-${input.architecture}.dmg`);
    const pkg = { name: 'app-usagemonitor', version: published029.version,
      tibotattleDistribution: createProductionDistributionMetadata({ ...published029, target }) };
    const plist = { CFBundleIdentifier: 'com.usagemonitor.local', CFBundleShortVersionString: published029.version,
      CFBundleVersion: published029.bundleVersion };
    assert.deepEqual(runner.validateProductionUpdatePredecessorMetadata(input, pkg, plist), pkg.tibotattleDistribution);
    for (const change of [{ schemaVersion: fixture().schemaVersion }, { schemaVersion: terraFixture().schemaVersion },
      { version: '0.1.29', bundleVersion: '1037' }, { bundleVersion: '1037' }, { bundleVersion: identity.buildNumber },
      { buildNumber: '2026112102' }, { buildNumber: 2026112101 },
      { predecessorUrl: 'https://example.invalid' }, { feedUrl: 'https://example.invalid' }]) {
      assert.throws(() => runner.validateProductionUpdateIntake({ ...identity, ...change }));
    }
    for (const change of [{ sourceRevision: 'a'.repeat(40) }, { buildNumber: identity.buildNumber },
      { target: target === 'darwin-arm64' ? 'darwin-x64' : 'darwin-arm64' }]) {
      const altered = structuredClone(pkg);
      Object.assign(altered.tibotattleDistribution, change);
      assert.throws(() => runner.validateProductionUpdatePredecessorMetadata(input, altered, plist));
    }
    assert.throws(() => runner.validateProductionUpdatePredecessorMetadata(input, pkg, { ...plist, CFBundleVersion: '1038' }));
  }
});
test('v4 pins published 028 bytes and admits only the allocated 029 successor', async () => {
  const manifestBytes = await readFile(new URL('./fixtures/releases/v0.1.28/release-manifest.json', import.meta.url));
  assert.equal(hash(manifestBytes), '459b89538461b4249dc38e9bbcb5f7c6eb8f49b202856f3cc4f1db8a57650f89');
  const manifest = JSON.parse(manifestBytes);
  assert.equal(manifest.commit, 'bf84bc6c04372bb2cee64ef4a4f29981432fc3eb');
  const expected = { 'darwin-arm64': 'e647bdcc545f43162ca1fa746b13ea2bb3125ec4e84e1860f51d057bc69f041f',
    'darwin-x64': 'cecd6cc5b9c68edbfc6764660356d792d772d0b18af1d1ae14d3135fa682ae92' };
  for (const target of Object.keys(expected)) {
    const input = runner.validateProductionUpdateIntake(terraFixture(target));
    assert.equal(input.predecessorDmgSha256, expected[target]);
    assert.equal(manifest.artifacts.find(row => row.platform === 'macos' && row.architecture === input.architecture).sha256, input.predecessorDmgSha256);
    assert.equal(input.predecessorUrl, 'https://github.com/adamallcock/tibotattle/releases/download/v0.1.28/TiboTattle-0.1.28-mac-' + input.architecture + '.dmg');
    assert.equal(input.candidateUrl, 'https://github.com/adamallcock/tibotattle/releases/download/v0.1.29/TiboTattle-0.1.29-mac-' + input.architecture + '.dmg');
    assert.equal(input.feedUrl, runner.validateProductionUpdateIntake(replacementFixture(target)).feedUrl);
    const pkg = { name: 'app-usagemonitor', version: '0.1.28', tibotattleDistribution: createProductionDistributionMetadata({
      version: '0.1.28', sourceRevision: 'bf84bc6c04372bb2cee64ef4a4f29981432fc3eb', buildNumber: '2026100901', target }) };
    const plist = { CFBundleIdentifier: 'com.usagemonitor.local', CFBundleShortVersionString: '0.1.28', CFBundleVersion: '1036' };
    assert.deepEqual(runner.validateProductionUpdatePredecessorMetadata(input, pkg, plist), pkg.tibotattleDistribution);
    for (const patch of [{ schemaVersion: replacementFixture().schemaVersion }, { schemaVersion: 'toString' },
      { version: '0.1.28', bundleVersion: '1036' }, { bundleVersion: '1036' }, { buildNumber: '2026100901' },
      { buildNumber: '2026102602' }, { predecessorVersion: '0.1.26' }, { predecessorDmgSha256: expected[target] },
      { feedUrl: 'https://example.invalid/feed.yml' }]) {
      assert.throws(() => runner.validateProductionUpdateIntake({ ...terraFixture(target), ...patch }));
    }
    for (const patch of [{ version: '0.1.26' }, { sourceRevision: 'a'.repeat(40) }, { buildNumber: '2026092701' }]) {
      const bad = structuredClone(pkg); Object.assign(bad.tibotattleDistribution, patch);
      assert.throws(() => runner.validateProductionUpdatePredecessorMetadata(input, bad, plist));
    }
    assert.throws(() => runner.validateProductionUpdatePredecessorMetadata(input, pkg, { ...plist, CFBundleVersion: '1037' }));
  }
});

test('v3 binds the replacement identity to unchanged 026 predecessor bytes without widening v2', () => {
  for (const target of ['darwin-arm64', 'darwin-x64']) {
    const old = runner.validateProductionUpdateIntake(currentFixture(target));
    const input = runner.validateProductionUpdateIntake(replacementFixture(target));
    assert.equal(input.predecessorDmgSha256, old.predecessorDmgSha256);
    assert.equal(input.predecessorUrl, old.predecessorUrl);
    assert.equal(input.feedUrl, old.feedUrl);
    assert.equal(input.candidateUrl, 'https://github.com/adamallcock/tibotattle/releases/download/v0.1.28/TiboTattle-0.1.28-mac-' + input.architecture + '.dmg');
    for (const patch of [{ schemaVersion: currentFixture().schemaVersion }, { schemaVersion: 'toString' },
      { schemaVersion: 'tibotattle-production-electron-update-intake-v4' }, { version: '0.1.27', bundleVersion: '1035' },
      { version: '0.1.29', bundleVersion: '1037' }, { bundleVersion: '1035' }, { buildNumber: '2026100301' },
      { buildNumber: '2026100902' }, { feedUrl: 'https://example.invalid/feed.yml' }, { predecessorVersion: '0.1.27' }]) {
      assert.throws(() => runner.validateProductionUpdateIntake({ ...replacementFixture(target), ...patch }));
    }
  }
});

test('v2 binds only the immutable 026 predecessor and 027 successor on both architectures', () => {
  const expected = { 'darwin-arm64': '7b5f66d91c9f1b8c1537505da860c67177d2b489ee6fb90d445d97c7e46cc9ec',
    'darwin-x64': '3806a1ce2650350b69faff759287c08a5f146acfb9c26e3b3b04abb5cf8896c3' };
  for (const target of Object.keys(expected)) {
    const input = runner.validateProductionUpdateIntake(currentFixture(target));
    assert.equal(input.predecessorDmgSha256, expected[target]);
    assert.equal(input.predecessorUrl, 'https://github.com/adamallcock/tibotattle/releases/download/v0.1.26/TiboTattle-0.1.26-mac-' + input.architecture + '.dmg');
    assert.equal(input.candidateUrl, 'https://github.com/adamallcock/tibotattle/releases/download/v0.1.27/TiboTattle-0.1.27-mac-' + input.architecture + '.dmg');
    assert.equal(input.feedUrl, 'https://updates.tibotattle.com/electron/stable/' + target + '/latest-mac.yml');
    const historical = runner.validateProductionUpdateIntake({ ...currentFixture(target), schemaVersion: fixture().schemaVersion });
    assert.equal(historical.predecessorDmgSha256, runner.ELECTRON_020_DMG[target]);
    assert.match(historical.predecessorUrl, /download\/v0\.1\.20\/TiboTattle-0\.1\.20-/u);
  }
  for (const key of Object.keys(currentFixture())) {
    const bad = currentFixture(); delete bad[key]; assert.throws(() => runner.validateProductionUpdateIntake(bad));
  }
  for (const patch of [{ schemaVersion: 'tibotattle-production-electron-update-intake-v3' }, { schemaVersion: 'toString' },
    { version: '0.1.26', bundleVersion: '1034' }, { version: '0.1.28', bundleVersion: '1036' }, { bundleVersion: '1034' },
    { predecessorVersion: '0.1.20' }, { predecessorDmgSha256: runner.ELECTRON_020_DMG['darwin-arm64'] },
    { predecessorUrl: 'https://example.invalid/old.dmg' }, { feedUrl: 'https://example.invalid/feed.yml' },
    { feedScope: 'isolated_test_feed' }, { target: 'linux-x64' }, { predecessorAsarSha256: 'F'.repeat(64) }]) {
    assert.throws(() => runner.validateProductionUpdateIntake({ ...currentFixture(), ...patch }));
  }
});
test('predecessor metadata refuses mixed source, build, bundle, architecture and historical version identities', () => {
  for (const target of ['darwin-arm64', 'darwin-x64']) for (const make of [fixture, currentFixture, replacementFixture]) {
    const legacy = make === fixture;
    const input = runner.validateProductionUpdateIntake(make(target));
    const predecessor = legacy ? { version: '0.1.20', sourceRevision: runner.ELECTRON_020_SOURCE,
      buildNumber: '2026091104', bundleVersion: '2026091104' }
      : { version: '0.1.26', sourceRevision: 'acfc385c95b49b8e1040cedfa857659b49a61d8d', buildNumber: '2026092701', bundleVersion: '1034' };
    const pkg = { name: 'app-usagemonitor', version: predecessor.version,
      tibotattleDistribution: createProductionDistributionMetadata({ ...predecessor, target }) };
    const plist = { CFBundleIdentifier: 'com.usagemonitor.local', CFBundleShortVersionString: predecessor.version,
      CFBundleVersion: predecessor.bundleVersion };
    assert.deepEqual(runner.validateProductionUpdatePredecessorMetadata(input, pkg, plist), pkg.tibotattleDistribution);
    for (const change of [p => p.name = 'unrelated-app', p => p.version = legacy ? '0.1.26' : '0.1.20',
      p => p.tibotattleDistribution.sourceRevision = 'b'.repeat(40), p => p.tibotattleDistribution.buildNumber = '2026091106',
      p => p.tibotattleDistribution.target = target === 'darwin-arm64' ? 'darwin-x64' : 'darwin-arm64',
      p => p.tibotattleDistribution.channel = 'preview', p => p.tibotattleDistribution.updateFeed = 'https://example.invalid']) {
      const bad = structuredClone(pkg); change(bad);
      assert.throws(() => runner.validateProductionUpdatePredecessorMetadata(input, bad, plist));
    }
    for (const patch of [{ CFBundleIdentifier: 'unrelated-app' }, { CFBundleShortVersionString: '0.1.22' },
      { CFBundleVersion: legacy ? '1034' : '2026092701' }]) {
      assert.throws(() => runner.validateProductionUpdatePredecessorMetadata(input, pkg, { ...plist, ...patch }));
    }
    assert.throws(() => runner.validateProductionUpdatePredecessorMetadata(
      runner.validateProductionUpdateIntake(legacy ? currentFixture(target) : fixture(target)), pkg, plist));
  }
});
test('live feed must bind both exact artifacts and cannot redirect the updater', () => {
  const identities = [fixture(), { ...fixture(), version: '0.1.23', bundleVersion: '1030' },
    currentFixture(), replacementFixture(), terraFixture(), modelSupportFixture(), durableHistoryFixture(),
    astraFixture('darwin-arm64')];
  for (const identity of identities) {
    const { version } = identity;
    const zip = Buffer.from('signed ZIP'), dmg = Buffer.from('signed DMG');
    const input = runner.validateProductionUpdateIntake({ ...identity, zipSha256: hash(zip), dmgSha256: hash(dmg) });
    const manifest = { version, files: [[input.zipFileName, zip], [input.dmgFileName, dmg]].map(([url, b]) => ({ url, size: b.length, sha512: hash(b, 'sha512', 'base64') })),
      path: input.zipFileName, sha512: hash(zip, 'sha512', 'base64') };
    assert.equal(runner.validateProductionMacUpdateFeed(input, manifest, zip, dmg), true);
    for (const change of [m => m.version = version === '0.1.23' ? '0.1.22' : '0.1.23', m => m.path = '../candidate.zip', m => m.files[0].url = 'https://example.com/candidate.zip',
      m => m.files[0].size++, m => m.files[0].sha512 = m.files[1].sha512, m => m.sha512 = m.files[1].sha512,
      m => m.files.push(m.files[0]), m => m.packages = {}]) {
      const bad = structuredClone(manifest); change(bad); assert.throws(() => runner.validateProductionMacUpdateFeed(input, bad, zip, dmg));
    }
    assert.throws(() => runner.validateProductionMacUpdateFeed(input, manifest, Buffer.from('altered'), dmg));
  }
});
test('plan reads intake only and makes no artifact, feed, process or signed-app acceptance claim', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'production-update-plan-')));
  try {
    const identity = { ...fixture(), version: '0.1.23', bundleVersion: '1030', buildNumber: '2026091301' };
    const intakePath = join(directory, 'intake.json'); await writeFile(intakePath, JSON.stringify(identity), { mode: 0o600 });
    const result = await runner.runProductionUpdate({ execute: false, intakePath });
    assert.equal(result.status, 'planned');
    for (const key of ['sourceRevision', 'version', 'bundleVersion', 'buildNumber']) assert.equal(result[key], identity[key]);
    for (const key of ['productionFeedVerified', 'signedArtifactVerified', 'disposableAccountVerified', 'updaterRelaunchedCandidate', 'candidateCopiedByRunner', 'ownedProcessesStopped']) assert.equal(result[key], false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
const published026 = ['0.1.26', 'acfc385c95b49b8e1040cedfa857659b49a61d8d', '2026092701', '1034'];
const published028 = ['0.1.28', 'bf84bc6c04372bb2cee64ef4a4f29981432fc3eb', '2026100901', '1036'];
for (const [make, schema, published] of [[currentFixture, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V2, published026],
  [replacementFixture, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V3, published026],
  [terraFixture, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V4, published028],
  [modelSupportFixture, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V5, Object.values(published029)],
  [durableHistoryFixture, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V6, Object.values(published030)],
  [astraFixture, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V7, Object.values(published031)],
  [recoveryFixture, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V8, Object.values(published032)],
  [catalogFixture, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V9, Object.values(published033)],
  [retainedFixture, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V10, Object.values(published034)],
  [successorFixture, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V11, Object.values(published034)],
  [currentSuccessorFixture, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V12, Object.values(published036)]]) test(`${schema} plan retains unqualified native and credential assertions`, async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'production-update-plan-v2-')));
  try {
    for (const target of ['darwin-arm64', 'darwin-x64']) {
      const identity = make(target), intakePath = join(directory, target + '.json');
      await writeFile(intakePath, JSON.stringify(identity), { mode: 0o600 });
      const result = await runner.runProductionUpdate({ execute: false, intakePath });
      assert.equal(result.status, 'planned');
      assert.equal(result.schemaVersion, schema);
      for (const key of ['version', 'buildNumber', 'bundleVersion', 'sourceRevision']) assert.equal(result[key], identity[key]);
      assert.deepEqual([result.predecessorVersion, result.predecessorSourceRevision,
        result.predecessorBuildNumber, result.predecessorBundleVersion], published);
      assert.equal(result.predecessorProcessesExitedNaturally, false);
      for (const key of ['postRestartActivityIndexed', 'postRestartRefreshNoDuplicates']) {
        const checksPostRestart = [
          runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V6, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V7,
          runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V8, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V9,
          runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V10, runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V11,
          runner.ELECTRON_PRODUCTION_UPDATE_SCHEMA_V12,
        ].includes(schema);
        assert.equal(result[key], checksPostRestart ? false : undefined);
      }
      for (const key of ['productionFeedVerified', 'signedArtifactVerified', 'disposableAccountVerified',
        'updaterRelaunchedCandidate', 'candidateCopiedByRunner', 'ownedProcessesStopped', 'existingCredentialFixture', 'feedOverrideApplied']) {
        assert.equal(result[key], false, key);
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('runner leaves the signed application and production feed under their actual owners', async () => {
  const source = await readFile(new URL('../scripts/smoke-electron-macos-production-update.mjs', import.meta.url), 'utf8');
  assert.match(source, /copyPredecessor\(predecessorDmg/);
  assert.doesNotMatch(source, /copyPredecessor\(candidate|setFeedURL|--inspect|codesign[^\n]*--sign|process\.env\.[A-Z_]+\s*=/);
  assert.match(source, /assertExtractedSignedMacBundle\(candidateDmg, app/);
  assert.match(source, /verifySparkleTransitionCandidate\(input, app\)/);
  assert.match(source, /installUpdateAndRestart\(\)/);
  assert.match(source, /stopVerifiedMacTransitionProcesses/);
  assert.match(source, /assertSignedReplacementContinuity\(seeded, before/);
});

test('both workflow bodies parse as JavaScript and preserve fixed targets without shell interpolation', async () => {
  const workflow = await readFile(new URL('../.github/workflows/electron-macos-production-update.yml', import.meta.url), 'utf8');
  const scripts = [...workflow.matchAll(/node --input-type=module <<'NODE'\n([\s\S]*?)          NODE/g)].map(m => m[1].replace(/^          /gm, ''));
  assert.equal(scripts.length, 2);
  for (const script of scripts) {
    execFileSync(process.execPath, ['--input-type=module', '--check'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] });
    assert.match(script, /env\.SELECTED_TARGET/);
    assert.match(script, /env\.SELECTED_RUNNER !== env\.GITHUB_SHA/);
    assert.doesNotMatch(script, /\$\{\{/);
  }
  assert.match(workflow, /acceptance_x64:[\s\S]*?runs-on: macos-15-intel\n/);
  assert.doesNotMatch(workflow, /runs-on: macos-26-intel/);
  assert.match(workflow, /runs-on: macos-26\n/);
  assert.doesNotMatch(workflow, /contents: write|secrets\.|pull_request_target/);
});

test('failure classification emits fixed content-free fields and preserves command versus file failures', () => {
  assert.deepEqual(runner.classifyProductionUpdateFailure({code:'ENOENT',message:'/private/path',stderr:'secret'}),
    {code:'ENOENT',exitCode:null,signal:null,kind:'system_error'});
  assert.deepEqual(runner.classifyProductionUpdateFailure({status:1,cmd:'private command'}),
    {code:null,exitCode:1,signal:null,kind:'command_exit'});
  assert.deepEqual(runner.classifyProductionUpdateFailure({signal:'SIGKILL'}),
    {code:null,exitCode:null,signal:'SIGKILL',kind:'command_signal'});
  assert.deepEqual(runner.classifyProductionUpdateFailure({code:'/secret',status:'1',signal:'private'}),
    {code:null,exitCode:null,signal:null,kind:'unclassified'});
});
test('launch substages survive through the existing failure field without emitting arbitrary diagnostics', () => {
  for (const stage of ['predecessor_baseline', 'controlled_restart']) {
    assert.equal(runner.productionUpdateFailureStage({ signedLaunchStage: 'dashboard_target', stage: '/private/path' }, stage),
      stage + '_dashboard_target');
    assert.equal(runner.productionUpdateFailureStage({ signedLaunchStage: '/private/path', stage: 'startup' }, stage), stage);
  }
  assert.equal(runner.productionUpdateFailureStage({ signedLaunchStage: 'dashboard_target' }, 'fixed_production_feed'), 'fixed_production_feed');
  assert.equal(runner.productionUpdateFailureStage({ updateStage: 'production_feed_digest' }, 'fixed_production_feed'), 'production_feed_digest');
  assert.equal(runner.productionUpdateFailureStage({ transitionStage: 'process_identity' }, 'successor_process_capture'), 'process_identity');
  for (const replacementStage of ['database_integrity', 'retained_state_changed', 'preferences_changed', 'opt_out_changed',
    'unsafe_path', 'unsafe_file', 'changed_file']) {
    assert.equal(runner.productionUpdateFailureStage({ replacementStage }, 'successor_continuity'),
      'successor_continuity_' + replacementStage);
  }
  assert.equal(runner.productionUpdateFailureStage({ replacementStage: '/private/secret', message: 'private row' }, 'successor_state_read'),
    'successor_state_read');
});

test('updater successor excludes an orphaned old companion but keeps new main and descendant semantics', () => {
  const executable = '/qualified/TiboTattle.app/Contents/MacOS/TiboTattle';
  const row = (pid, parent, command = executable) => ({pid, parent, group:pid, command});
  const old = new Set([100, 101]);
  assert.equal(runner.selectProductionUpdateSuccessor([row(100,1), row(101,100)], executable, 100, old), null);
  // This was incorrectly accepted as a new main solely because PID101 != PID100.
  assert.equal(runner.selectProductionUpdateSuccessor([row(101,1)], executable, 100, old), null);
  const successor = runner.selectProductionUpdateSuccessor([row(101,1),row(200,1),row(201,200)], executable,100,old);
  assert.equal(successor.pid,200);
  // No successor is admitted while the old main remains alive.
  assert.equal(runner.selectProductionUpdateSuccessor([row(100,1),row(200,1)],executable,100,old),null);
  // Unknown independent roots remain ambiguous; they are not ignored for a green result.
  assert.throws(() => runner.selectProductionUpdateSuccessor([row(101,1),row(200,1),row(300,1)],executable,100,old));
  assert.throws(() => runner.selectProductionUpdateSuccessor([row(200,1)],executable,100,new Set()));
});

test('v2 requires every old process identity to exit before successor acceptance', () => {
  const executable = '/qualified/TiboTattle.app/Contents/MacOS/TiboTattle', helper = '/qualified/companion';
  const startedAt = 'Sun Oct 4 02:00:00 2026';
  const row = (pid, parent, command = executable, start = startedAt) => ({ pid, parent, group: pid, command, startedAt: start });
  const old = new Map([[100, executable + '\n' + startedAt], [101, helper + '\n' + startedAt]]);
  const select = rows => runner.selectCurrentProductionUpdateSuccessor(rows, executable, 100, old);
  assert.equal(select([row(100, 1), row(200, 1)]), null, 'old main still alive');
  assert.equal(select([row(101, 1, helper), row(200, 1)]), null, 'orphaned old companion still alive');
  assert.equal(select([row(101, 1, '/qualified/exec-replacement'), row(200, 1)]), null,
    'exec does not retire the same PID and start-time identity');
  assert.equal(select([row(101, 1, helper, null), row(200, 1)]), null, 'unknown start time is not proof of exit');
  assert.equal(select([row(200, 1), row(201, 200)]).pid, 200);
  assert.equal(select([row(101, 1, helper, 'Sun Oct 4 03:00:00 2026'), row(200, 1)]).pid, 200,
    'reused PID with a different start time is not the captured predecessor');
  assert.equal(select([row(100, 1, executable, 'Sun Oct 4 03:00:00 2026')]), null,
    'a previously captured PID never becomes the accepted successor');
  assert.throws(() => select([row(200, 1), row(300, 1)]), 'independent new roots remain ambiguous');
  for (const processes of [new Set([100]), new Map(), new Map([[100, null]]), new Map([[100, executable + '\n']])]) {
    assert.throws(() => runner.selectCurrentProductionUpdateSuccessor([row(200, 1)], executable, 100, processes));
  }
});

test('actual capture produces a detached valid snapshot before Install even when a descendant disappears', () => {
  const appPath = '/synthetic/TiboTattle.app', executable = appPath + '/Contents/MacOS/TiboTattle';
  const start = 'Sun Oct 4 02:00:00 2026', helper = '/synthetic/helper';
  const row = (pid, parent, command = executable, startedAt = start) => ({ pid, parent, group: pid, command, startedAt });
  for (const currentRoute of [false, true]) {
    const knownProcesses = new Map();
    captureMacTransitionProcesses(appPath, 100, knownProcesses, { readProcesses: () => [row(100, 1), row(101, 100, helper)] });
    let calls = 0;
    const snapshot = runner.requestProductionUpdateInstall({ appPath, predecessorPid: 100, knownProcesses, currentRoute,
      install: () => { calls += 1; return Promise.resolve(); } }, {
      readProcesses: () => readMacTransitionProcesses({ run: () => ` 100 1 100 Sun Oct  4 02:00:00 2026     ${executable}\n` }),
    });
    assert.equal(calls, 1);
    assert.notEqual(snapshot, knownProcesses);
    assert.deepEqual([...snapshot.keys()], [100, 101]);
    knownProcesses.set(300, executable + '\n' + start);
    assert.equal(snapshot.has(300), false, 'later cleanup capture cannot change predecessor evidence');
    if (!currentRoute) { assert.ok(snapshot instanceof Set); continue; }
    assert.equal(snapshot.get(101), helper + '\n' + start);
    assert.equal(runner.selectCurrentProductionUpdateSuccessor([row(101, 1, helper), row(200, 1)], executable, 100, snapshot), null);
    assert.equal(runner.selectCurrentProductionUpdateSuccessor([row(101, 1, helper, '  Sun Oct  4 02:00:00 2026  '), row(200, 1)], executable, 100, snapshot), null,
      'timestamp padding cannot create false natural-exit evidence');
    assert.equal(runner.selectCurrentProductionUpdateSuccessor([row(101, 1, helper, null), row(200, 1)], executable, 100, snapshot), null);
    assert.equal(runner.selectCurrentProductionUpdateSuccessor([row(101, 1, '/synthetic/unrelated', 'Sun Oct 4 03:00:00 2026'), row(200, 1)], executable, 100, snapshot).pid, 200);
    assert.equal(runner.selectCurrentProductionUpdateSuccessor([row(100, 1, executable, 'Sun Oct 4 03:00:00 2026')], executable, 100, snapshot), null);
  }
});

test('unresolved live captures and failed resamples prevent Install without poisoning valid history', () => {
  const appPath = '/synthetic/TiboTattle.app', executable = appPath + '/Contents/MacOS/TiboTattle';
  const start = 'Sun Oct 4 02:00:00 2026';
  const row = (pid, parent, startedAt = start) => ({ pid, parent, group: pid, command: executable, startedAt });
  const samples = [
    () => [row(100, 1), row(101, 100, null), row(102, 101)],
    () => [row(100, 1), row(101, 100, ''), row(102, 101)],
    () => [row(100, 1, '')],
    () => [row(100, 1, 'Sun Oct 4 03:00:00 2026')],
    () => [],
    () => { throw new Error('private inventory failure'); },
  ];
  for (const readProcesses of samples) {
    const knownProcesses = new Map();
    captureMacTransitionProcesses(appPath, 100, knownProcesses, { readProcesses: () => [row(100, 1), row(101, 100)] });
    const before = new Map(knownProcesses);
    let installed = false;
    assert.throws(() => runner.requestProductionUpdateInstall({ appPath, predecessorPid: 100, knownProcesses, currentRoute: true,
      install: () => { installed = true; return Promise.resolve(); } }, { readProcesses }),
    error => error.updateStage === 'predecessor_process_identity' && error.message === 'SIGNED_PRODUCTION_UPDATE_REFUSED');
    assert.equal(installed, false);
    assert.deepEqual(knownProcesses, before);
  }
  for (const fingerprint of [null, executable + '\n', executable + '\nprivate invalid time']) {
    let installed = false;
    assert.throws(() => runner.requestProductionUpdateInstall({ appPath, predecessorPid: 100,
      knownProcesses: new Map([[100, fingerprint]]), currentRoute: true,
      install: () => { installed = true; return Promise.resolve(); } }, { readProcesses: () => [row(100, 1)] }),
    error => error.updateStage === 'predecessor_process_identity');
    assert.equal(installed, false, 'unsafe historical entries are refused, never filtered');
  }
});

const pollingApp = '/synthetic/TiboTattle.app', pollingExecutable = pollingApp + '/Contents/MacOS/TiboTattle';
const pollingStart = 'Sun Oct 4 02:00:00 2026';
const pollingRow = (pid, parent, command = pollingExecutable, startedAt = pollingStart) => ({ pid, parent, group: pid, command, startedAt });
function pollingFixture(currentRoute = true, initialRows = [pollingRow(100, 1)]) {
  const knownProcesses = new Map();
  const predecessorProcesses = runner.requestProductionUpdateInstall({ appPath: pollingApp, predecessorPid: 100,
    knownProcesses, currentRoute, install: () => Promise.resolve() }, { readProcesses: () => initialRows });
  return { appPath: pollingApp, predecessorPid: 100, knownProcesses, predecessorProcesses, currentRoute };
}

test('post-Install observer waits for same-start exec, zombie or unknown start to exit before selecting from that same sample', async () => {
  for (const currentRoute of [false, true]) {
    const input = pollingFixture(currentRoute), before = new Map(input.knownProcesses);
    const samples = [
      [pollingRow(100, 1, '/synthetic/exec-replacement'), pollingRow(200, 1)],
      [pollingRow(100, 1, '<defunct>'), pollingRow(200, 1)],
      [pollingRow(100, 1, pollingExecutable, null), pollingRow(200, 1)],
      [pollingRow(200, 1)],
    ];
    let reads = 0, elapsed = 0;
    const selected = await runner.waitForProductionUpdateSuccessor(input, {
      readProcesses: () => { assert.ok(reads < samples.length, 'one inventory per observation and selection'); return samples[reads++]; },
      now: () => elapsed, sleep: async milliseconds => { assert.equal(milliseconds, 300); elapsed += milliseconds; },
    });
    assert.equal(selected, 200);
    assert.equal(reads, 4);
    assert.equal(elapsed, 900);
    assert.deepEqual(input.knownProcesses, before, 'transitional rows never replace the proven identity or own the successor');
  }
});

test('post-Install unknown descendant remains pending through orphaning and timestamp recovery until observed exit', async () => {
  const input = pollingFixture(), before = new Map(input.knownProcesses);
  const samples = [
    [pollingRow(100, 1), pollingRow(101, 100, pollingExecutable, ''), pollingRow(102, 101), pollingRow(200, 1)],
    [pollingRow(101, 1), pollingRow(102, 101), pollingRow(200, 1)],
    [pollingRow(102, 1), pollingRow(200, 1)],
    [pollingRow(200, 1)],
  ];
  let reads = 0, elapsed = 0;
  assert.equal(await runner.waitForProductionUpdateSuccessor(input, {
    readProcesses: () => { assert.ok(reads < samples.length); return samples[reads++]; },
    now: () => elapsed, sleep: async milliseconds => {
      elapsed += milliseconds;
      assert.deepEqual(input.knownProcesses, before, 'neither the unknown parent nor its descendants acquire ownership');
    },
  }), 200);
  assert.equal(reads, 4);
  assert.equal(elapsed, 900);
  assert.deepEqual(input.knownProcesses, before);
});

test('an unresolved new descendant reusing a historical PID stays pending after orphaning with a different start', async () => {
  const input = pollingFixture(true, [pollingRow(100, 1), pollingRow(101, 100)]);
  const before = new Map(input.knownProcesses);
  const samples = [
    [pollingRow(100, 1), pollingRow(101, 100, pollingExecutable, null), pollingRow(200, 1)],
    [pollingRow(101, 1, pollingExecutable, 'Sun Oct 4 03:00:00 2026'), pollingRow(200, 1)],
    [pollingRow(200, 1)],
  ];
  let reads = 0, elapsed = 0;
  assert.equal(await runner.waitForProductionUpdateSuccessor(input, {
    readProcesses: () => { assert.ok(reads < samples.length); return samples[reads++]; },
    now: () => elapsed, sleep: async milliseconds => { elapsed += milliseconds; },
  }), 200);
  assert.equal(reads, 3, 'the orphaned reused PID cannot be silently dropped from pending');
  assert.equal(elapsed, 600);
  assert.deepEqual(input.knownProcesses, before);
});

test('persistent post-Install uncertainty exhausts the original fixed 180-second timeout', async () => {
  for (const unresolved of ['exec', 'orphan']) {
    const input = pollingFixture(), before = new Map(input.knownProcesses);
    let elapsed = 0, reads = 0;
    await assert.rejects(runner.waitForProductionUpdateSuccessor(input, {
      readProcesses: () => {
        reads += 1;
        if (unresolved === 'exec') return [pollingRow(100, 1, '<defunct>'), pollingRow(200, 1)];
        return reads === 1
          ? [pollingRow(100, 1), pollingRow(101, 100, pollingExecutable, null), pollingRow(200, 1)]
          : [pollingRow(101, 1), pollingRow(200, 1)];
      },
      now: () => elapsed, sleep: async milliseconds => { assert.equal(milliseconds, 300); elapsed += milliseconds; },
    }), error => error.updateStage === 'updater_relaunch' && error.message === 'SIGNED_PRODUCTION_UPDATE_REFUSED');
    assert.equal(elapsed, 180000);
    assert.equal(reads, 600);
    assert.deepEqual(input.knownProcesses, before);
  }
});

test('post-Install malformed evidence and inventory failures remain fatal without entering the pending timer', async () => {
  const cases = [
    { knownProcesses: new Map([[100, null]]) },
    { predecessorProcesses: new Map([[100, null]]) },
    { readProcesses: () => [pollingRow(100, 1), pollingRow(100, 1)] },
    { readProcesses: () => [{ ...pollingRow(100, 1), parent: null }] },
    { readProcesses: () => [pollingRow(100, 1, 'malformed\0command')] },
    { readProcesses: () => [pollingRow(100, 1, pollingExecutable, {})] },
    { readProcesses: () => { throw new Error('private unexpected inventory failure'); } },
  ];
  for (const { readProcesses = () => [pollingRow(100, 1)], ...patch } of cases) {
    let sleeps = 0;
    await assert.rejects(runner.waitForProductionUpdateSuccessor({ ...pollingFixture(), ...patch }, {
      readProcesses, now: () => 0, sleep: async () => { sleeps += 1; assert.fail('fatal state must not wait'); },
    }), error => ['process_identity', 'process_inventory', 'predecessor_process_identity'].includes(error.transitionStage ?? error.updateStage)
      && !error.message.includes('private'));
    assert.equal(sleeps, 0);
  }
});
test('replacement verification refreshes the real ASAR path cache after an updater swaps bytes', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'production-asar-replacement-')));
  const app = join(directory, 'TiboTattle.app'), resource = join(app, 'Contents', 'Resources');
  const archive = join(resource, 'app.asar');
  const req = createRequire(import.meta.url), loaded = createRequire(req.resolve('electron-builder'))('@electron/asar');
  const api = loaded.default ?? loaded;
  try {
    await mkdir(resource, { recursive: true });
    for (const [version, padding] of [['0.1.20', 'old'], ['0.1.22', 'new'.repeat(200)]]) {
      const source = join(directory, version); await mkdir(source);
      await writeFile(join(source, 'a.txt'), padding);
      await writeFile(join(source, 'package.json'), JSON.stringify({name:'app-usagemonitor',version}));
      await finished(await api.createPackage(source, join(directory, version + '.asar')));
    }
    await copyFile(join(directory, '0.1.20.asar'), archive);
    assert.equal(JSON.parse(api.extractFile(archive,'package.json').toString()).version, '0.1.20');
    await copyFile(join(directory, '0.1.22.asar'), archive);
    // Cached offsets refer to the predecessor, although the entire file was replaced.
    assert.throws(() => JSON.parse(api.extractFile(archive,'package.json').toString()));
    const signedBytesBefore = hash(await readFile(archive));
    runner.refreshProductionUpdateArchiveIndex(app);
    assert.equal(JSON.parse(api.extractFile(archive,'package.json').toString()).version, '0.1.22');
    assert.equal(hash(await readFile(archive)), signedBytesBefore);
  } finally { api.uncache(archive); await rm(directory, { recursive:true, force:true }); }
});

const fixtureIndexSource = `import { value } from './fixture-value.js';
export const openLocalUnifiedIndex = () => value;
export const createUnifiedIndexWriter = () => {};
export const outcomeOrdinal = () => 0;
export const reasoningEffortOrdinal = () => 0;
export const readLocalUnifiedIndexCompatibility = () => {};
export const moduleUrl = import.meta.url;
`;
async function predecessorArchiveFixture(t, { source = fixtureIndexSource,
  ingest = 'export const ingestLocalUnifiedIndexIncrement = () => "pinned ingestion";', link = false, unpacked = false } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'production-predecessor-api-')));
  const app = join(directory, 'TiboTattle.app'), archive = join(app, 'Contents', 'Resources', 'app.asar');
  const tree = join(directory, 'source');
  const req = createRequire(import.meta.url), loaded = createRequire(req.resolve('electron-builder'))('@electron/asar');
  const api = loaded.default ?? loaded;
  t.after(async () => { api.uncache(archive); await rm(directory, { recursive: true, force: true }); });
  await mkdir(dirname(archive), { recursive: true });
  await mkdir(join(tree, 'src'), { recursive: true });
  await writeFile(join(tree, 'package.json'), JSON.stringify({ type: 'module' }));
  await writeFile(join(tree, 'src', 'local-unified-index.js'), source);
  await writeFile(join(tree, 'src', 'local-unified-index-ingest.js'), ingest);
  await writeFile(join(tree, 'src', 'fixture-value.js'), 'export const value = "pinned predecessor";');
  if (link) await symlink('fixture-value.js', join(tree, 'src', 'fixture-link.js'));
  if (unpacked) await writeFile(join(tree, 'native.node'), 'unbound native bytes');
  // ASAR 3.4.1 resolves to its writable stream before all archive bytes are flushed.
  await finished(await api.createPackageWithOptions(tree, archive, unpacked ? { unpack: '*.node' } : {}));
  const input = { directory, predecessorAsarSha256: hash(await readFile(archive)) };
  return { directory, app, archive, input };
}
const scratchNames = async directory => (await readdir(directory)).filter(name => name.startsWith('predecessor-index-'));

test('predecessor API loads exact packed archive bytes with private permissions and removes owned scratch', async t => {
  const { directory, app, archive, input } = await predecessorArchiveFixture(t, { unpacked: true });
  const before = await readFile(archive);
  const result = await runner.withProductionUpdatePredecessorIndex(input, app, async index => {
    const module = fileURLToPath(index.moduleUrl), extracted = dirname(dirname(module));
    assert.equal(index.openLocalUnifiedIndex(), 'pinned predecessor');
    assert.equal((await lstat(module)).mode & 0o777, 0o600);
    assert.equal((await lstat(extracted)).mode & 0o777, 0o700);
    assert.equal((await lstat(dirname(extracted))).mode & 0o777, 0o700);
    assert.deepEqual(await readFile(join(dirname(extracted), 'predecessor.asar')), before);
    await assert.rejects(lstat(join(extracted, 'native.node')), { code: 'ENOENT' });
    assert.equal((await scratchNames(directory)).length, 1);
    return 'accepted';
  });
  assert.equal(result, 'accepted');
  assert.deepEqual(await readFile(archive), before);
  assert.deepEqual(await scratchNames(directory), []);
});

for (const schemaVersion of ['tibotattle-production-electron-update-intake-v3', 'tibotattle-production-electron-update-intake-v4',
  'tibotattle-production-electron-update-intake-v5', 'tibotattle-production-electron-update-intake-v6',
  'tibotattle-production-electron-update-intake-v7', 'tibotattle-production-electron-update-intake-v8',
  'tibotattle-production-electron-update-intake-v9', 'tibotattle-production-electron-update-intake-v10',
  'tibotattle-production-electron-update-intake-v11', 'tibotattle-production-electron-update-intake-v12'])
  test(`${schemaVersion} loads and requires the verified predecessor public ingestion API`, async t => {
  const valid = await predecessorArchiveFixture(t);
  const result = await runner.withProductionUpdatePredecessorIndex({ ...valid.input,
    schemaVersion }, valid.app, (_index, ingest) => ingest());
  assert.equal(result, 'pinned ingestion');
  assert.deepEqual(await scratchNames(valid.directory), []);
  const missing = await predecessorArchiveFixture(t, { ingest: 'export const unrelated = true;' });
  await assert.rejects(runner.withProductionUpdatePredecessorIndex({ ...missing.input,
    schemaVersion }, missing.app, () => assert.fail('not admitted')),
  error => error.updateStage === 'predecessor_fixture_api');
  for (const schemaVersion of ['tibotattle-production-electron-update-intake-v1', 'tibotattle-production-electron-update-intake-v2']) {
    await runner.withProductionUpdatePredecessorIndex({ ...missing.input, schemaVersion }, missing.app, (_index, ingest) => assert.equal(ingest, null));
  }
  assert.deepEqual(await scratchNames(missing.directory), []);
});

test('retained-source fixture uses real ingestion and leaves one discoverable content-free zero-usage rollout', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'production-retained-fixture-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const codexHome = join(directory, 'codex'), native = join(directory, 'native');
  await mkdir(codexHome, { mode: 0o700 });
  await mkdir(join(codexHome, 'sessions'), { mode: 0o700 });
  const passes = [];
  const seeded = await runner.seedProductionUpdateRetainedNativeState(native, codexHome, currentIndex, async options => {
    const result = await ingestLocalUnifiedIndexIncrement(options);
    passes.push(result);
    return result;
  });
  assert.equal(seeded.usageRows, 2);
  assert.equal(seeded.quotaRows, 2);
  assert.equal(seeded.tokensInUncached, 203);
  assert.deepEqual(passes.map(result => [result.generation.status, result.generation.discoveredSourceCount,
    result.generation.indexedSourceCount, result.generation.usageEvents, result.generation.quotaOccurrences]),
  [['complete', 2, 2, 2, 2], ['complete', 1, 2, 2, 2]]);
  const onboarding = await inspectLocalOnboarding({ codexHome, stateRoot: native });
  assert.equal(onboarding.status, 'ready');
  assert.equal(onboarding.source.rolloutFilesPresent, true);
  assert.equal(onboarding.source.rolloutFilesObserved, 1);
  const infos = await localCodexLogScanner.discoverCodexRolloutInfos({ codexHome, startAt: '1970-01-01T00:00:00.000Z' });
  assert.equal(infos.length, 1);
  const names = await readdir(join(codexHome, 'sessions'));
  assert.deepEqual(names, ['rollout-2026-08-01T00-00-00-22222222-2222-4222-8222-222222222222.jsonl']);
  const source = join(codexHome, 'sessions', names[0]), content = await readFile(source, 'utf8');
  assert.equal(content, JSON.stringify({ timestamp: '2026-08-01T00:00:00.000Z', type: 'session_meta',
    payload: { id: '22222222-2222-4222-8222-222222222222' } }) + '\n');
  assert.equal((await lstat(source)).mode & 0o777, 0o600);
  const events = [], boundaries = [], tools = [];
  const extracted = await extractRolloutUsage(source, { size: Buffer.byteLength(content),
    onEvent: event => events.push(event), onBoundary: event => boundaries.push(event), onTool: event => tools.push(event) });
  assert.equal(extracted.diagnostics.sessionMetaRecords, 1);
  assert.equal(rolloutContentQuarantineReason(extracted), null);
  assert.deepEqual({ events, boundaries, tools }, { events: [], boundaries: [], tools: [] });
  for (let pass = 0; pass < 2; pass += 1) {
    const result = await ingestLocalUnifiedIndexIncrement({ codexHome, indexFile: join(native, 'local-unified-index-v1.sqlite'),
      secretFile: join(native, 'local-unified-index-device-salt-v1'), contractVersion: 'telemetry-contribution-v0.1' });
    assert.equal(result.unchanged, true);
    assert.equal(result.insertedUsageEvents, 0);
    assert.deepEqual(await readSignedReplacementState(native), seeded);
  }
  await assert.rejects(runner.seedProductionUpdateRetainedNativeState(native, codexHome, currentIndex, ingestLocalUnifiedIndexIncrement), { code: 'EEXIST' });
  assert.equal(await readFile(source, 'utf8'), content);
  assert.deepEqual(await readSignedReplacementState(native), seeded);
});

test('v8 verifies the original v12 digest and requires exactly one new null model-token field', async t => {
  const { stateRoot } = await successorStateFixture(t);
  const settings = { language: 'es', appearance: 'dark', refreshIntervalSeconds: 900, startAtLogin: false };
  const sharing = { enabled: false, transportStatus: 'off', noticeDue: false, basis: 'legacy_preserved' };
  const schema = recoveryFixture('darwin-arm64').schemaVersion;
  // Supply the signed readers' two different row shapes without changing a database.
  const reader = ({ version = 12, fields = {}, used = 41 } = {}) => ({
    openLocalUnifiedIndex(_path, options) {
      assert.deepEqual(options, { readOnly: true });
      return { close() {}, prepare(sql) {
        if (sql === 'PRAGMA quick_check') return { get: () => ({ quick_check: 'ok' }) };
        if (sql === 'PRAGMA user_version') return { get: () => ({ user_version: version }) };
        const rows = [1, 2].map(id => ({ id, observed_at_ms: id }));
        if (sql === 'SELECT * FROM usage_event ORDER BY event_key') {
          return { all: () => rows.map(row => ({ ...row, tokens_in_uncached: 100 + row.id, tokens_out_text: 5, ...fields })) };
        }
        if (sql === 'SELECT * FROM quota_observation ORDER BY id') return { all: () => rows.map(row => ({ ...row, used_percent: used })) };
        assert.equal(sql, 'SELECT * FROM quota_occurrence ORDER BY id');
        return { all: () => rows };
      } };
    },
  });
  const baseline = await readSignedReplacementState(stateRoot, reader());
  const expected = await runner.readProductionUpdateExpectedSuccessorHistory(stateRoot, reader(), schema, baseline, settings, sharing);
  const migrated = { version: 14, fields: { model_token_id: null } };
  const actual = await readSignedReplacementState(stateRoot, reader(migrated));
  assert.notEqual(baseline.recordDigest, actual.recordDigest);
  assert.equal(assertSignedReplacementContinuity(expected, actual, settings, sharing), true);
  assert.equal((await runner.readProductionUpdateExpectedSuccessorHistory(stateRoot, reader(),
    'tibotattle-production-electron-update-intake-v7', baseline, settings, sharing)).recordDigest, baseline.recordDigest);
  for (const input of [{ version: 11 }, { fields: { model_token_id: null } }, { fields: { tokens_out_text: 8 } }]) {
    await assert.rejects(runner.readProductionUpdateExpectedSuccessorHistory(stateRoot, reader(input), schema, baseline, settings, sharing),
      { replacementStage: 'retained_state_changed' });
  }
  for (const input of [{ fields: {} }, { fields: { model_token_id: 1 } }, { fields: { ...migrated.fields, unexpected: null } },
    { fields: { ...migrated.fields, tokens_out_text: 8 } }, { used: 90 }]) {
    const changed = await readSignedReplacementState(stateRoot, reader({ ...migrated, ...input }));
    assert.throws(() => assertSignedReplacementContinuity(expected, changed, settings, sharing),
      { replacementStage: 'retained_state_changed' });
  }
});

test('v6 post-restart activity adds one indexed event and quota observation without changing retired history', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'production-restart-activity-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const codexHome = join(directory, 'codex'), stateRoot = join(directory, 'state');
  await mkdir(codexHome, { mode: 0o700 });
  await mkdir(join(codexHome, 'sessions'), { mode: 0o700 });
  await runner.seedProductionUpdateRetainedNativeState(stateRoot, codexHome, currentIndex, ingestLocalUnifiedIndexIncrement);
  const before = await runner.readProductionUpdateHistoryPartition(stateRoot, currentIndex);
  assert.equal(before.quotaOccurrences, 2);
  assert.equal(before.additional.quotaOccurrences, 0);
  const settings = { language: 'es', appearance: 'dark', refreshIntervalSeconds: 900, startAtLogin: false };
  const sharing = { enabled: false, transportStatus: 'off', noticeDue: false, basis: 'legacy_preserved' };
  const check = { stateRoot, before, settings, sharing };
  await assert.rejects(runner.readProductionUpdatePostRestartActivity(check), { updateStage: 'restart_activity_continuity' });
  await runner.writeProductionUpdatePostRestartActivity(codexHome);
  await assert.rejects(runner.writeProductionUpdatePostRestartActivity(codexHome), { code: 'EEXIST' });
  const options = { codexHome, indexFile: join(stateRoot, 'local-unified-index-v1.sqlite'),
    secretFile: join(stateRoot, 'local-unified-index-device-salt-v1'), contractVersion: 'telemetry-contribution-v0.1' };
  const added = await ingestLocalUnifiedIndexIncrement(options);
  assert.equal(added.insertedUsageEvents, 1);
  const additional = await runner.readProductionUpdatePostRestartActivity(check);
  assert.deepEqual([additional.usageRows, additional.quotaRows, additional.quotaOccurrences, additional.tokensInUncached], [1, 1, 1, 105]);
  const replay = await ingestLocalUnifiedIndexIncrement(options);
  assert.equal(replay.unchanged, true);
  assert.equal(replay.insertedUsageEvents, 0);
  assert.deepEqual(await runner.readProductionUpdatePostRestartActivity({ ...check, priorAdditional: additional }), additional);
  await assert.rejects(runner.readProductionUpdatePostRestartActivity({ ...check, priorAdditional: { recordDigest: 'wrong' } }),
    { updateStage: 'restart_activity_continuity' });
  await assert.rejects(runner.readProductionUpdatePostRestartActivity({ ...check, before: { ...before, recordDigest: 'wrong' } }),
    { replacementStage: 'retained_state_changed' });
  // Canonical quota and usage rows cannot reveal a repeated source occurrence.
  const canonicalState = await readSignedReplacementState(stateRoot);
  const database = openLocalUnifiedIndex(options.indexFile);
  try {
    const insert = database.prepare(`INSERT INTO quota_occurrence
      (generation_id, source_local, source_offset, source_ordinal, surface_id, canonical_observation_id, observed_at_ms,
        provider, plan_type, limit_id, slot, slot_order, used_percent, resets_at_ms, duration_mins, admission)
      SELECT generation_id, source_local, source_offset + 1, source_ordinal, surface_id, canonical_observation_id,
        observed_at_ms, provider, plan_type, limit_id, slot, slot_order, used_percent, resets_at_ms, duration_mins, admission
      FROM quota_occurrence ORDER BY observed_at_ms DESC LIMIT 1`);
    assert.equal(insert.run().changes, 1);
  } finally { database.close(); }
  assert.deepEqual(await readSignedReplacementState(stateRoot), canonicalState);
  await assert.rejects(runner.readProductionUpdatePostRestartActivity({ ...check, priorAdditional: additional }),
    { updateStage: 'restart_activity_continuity' });
});

const REFRESH_ACCEPTED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REFRESH_COMPETING = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const REFRESH_GENERATION = { id: 4, fingerprint: 'generation-v2-' + 'a'.repeat(64) };
const REFRESH_TERMINAL = { id: REFRESH_ACCEPTED, status: 'succeeded', mode: 'detailed', buttonReady: true,
  indexStatus: 'ingested', unchanged: false, insertedUsageEvents: 1, usageEvents: 3, quotaOccurrences: 3,
  generationId: REFRESH_GENERATION.id, generationFingerprint: REFRESH_GENERATION.fingerprint };

function productionRefreshDashboard({ initialDisabled = 0, clickedStatus = 202, emitClickedRequest = true,
  statusReads = [REFRESH_TERMINAL] } = {}) {
  const url = 'http://127.0.0.1:49123/api/local/refresh';
  const frame = { id: 'main', loaderId: 'dashboard', url: 'http://127.0.0.1:49123/' };
  const listeners = new Map(), bodyRequests = [];
  const emit = (event, params) => listeners.get(event)?.(params);
  const post = (requestId, functionName, status) => {
    emit('Network.requestWillBeSent', { requestId, frameId: frame.id, loaderId: frame.loaderId,
      request: { method: 'POST', url }, initiator: { stack: { callFrames: [{ functionName }] } } });
    emit('Network.responseReceived', { requestId, response: { url, status } });
    emit('Network.loadingFinished', { requestId, encodedDataLength: 400 });
  };
  const requests = { Page: 0, Runtime: 0, Network: 0 };
  let now = 0, clicks = 0, buttonReads = 0, polls = 0;
  const dashboard = {
    on(event, listener) {
      assert.equal(listeners.has(event), false);
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
    async request(method, params) {
      if (method === 'Page.getFrameTree') { requests.Page++; return { frameTree: { frame } }; }
      if (method === 'Runtime.enable') { requests.Runtime++; return {}; }
      if (method === 'Runtime.setMaxCallStackSizeToCapture') {
        assert.deepEqual(params, { size: 20 });
        requests.Runtime++;
        return {};
      }
      if (method === 'Network.enable') { requests.Network++; return {}; }
      assert.equal(method, 'Network.getResponseBody');
      bodyRequests.push(params.requestId);
      return { body: JSON.stringify({ refresh: { refreshId: REFRESH_ACCEPTED, status: 'running', mode: 'detailed' } }) };
    },
    async evaluate(script) {
      if (script.includes('function productionUpdateRefreshClick')) {
        assert.match(script, /if \(!button \|\| button\.disabled\) return false/u);
        assert.match(script, /button\.click\(\)/u);
        if (buttonReads++ < initialDisabled) return false;
        clicks++;
        post('background', 'automaticRefresh', 202);
        if (emitClickedRequest) post('clicked', 'productionUpdateRefreshClick', clickedStatus);
        return true;
      }
      polls++;
      assert.match(script, /fetch\('\/api\/local\/refresh'/u);
      return statusReads.length > 1 ? statusReads.shift() : statusReads[0];
    },
  };
  const clock = { now: () => now, sleep: async ms => { now += ms; } };
  return { dashboard, clock, bodyRequests, requests, listeners,
    counts: () => ({ clicks, buttonReads, polls }) };
}

test('v6 waits for the button and binds the click to its accepted response and terminal attempt', async () => {
  const fixture = productionRefreshDashboard({ initialDisabled: 2,
    statusReads: [{ id: REFRESH_ACCEPTED, status: 'running', mode: 'detailed' },
      REFRESH_TERMINAL] });
  assert.deepEqual(await runner.runProductionUpdateDetailedRefresh(fixture.dashboard, fixture.clock), REFRESH_GENERATION);
  assert.deepEqual(fixture.bodyRequests, ['clicked']);
  assert.deepEqual(fixture.requests, { Page: 1, Runtime: 2, Network: 1 });
  assert.deepEqual(fixture.counts(), { clicks: 1, buttonReads: 3, polls: 2 });
  assert.equal(fixture.listeners.size, 0);
});

test('v6 waits for a successful startup attempt and enabled button before adding the new source', async () => {
  const states = [{ id: null, status: 'idle', buttonReady: true },
    { id: REFRESH_ACCEPTED, status: 'running', mode: 'quick', buttonReady: false },
    { id: REFRESH_ACCEPTED, status: 'succeeded', mode: 'quick', buttonReady: false },
    { id: REFRESH_ACCEPTED, status: 'succeeded', mode: 'quick', buttonReady: true }];
  const fixture = productionRefreshDashboard({ statusReads: states });
  await runner.waitForProductionUpdateStartupRefresh(fixture.dashboard, fixture.clock);
  assert.deepEqual(fixture.counts(), { clicks: 0, buttonReads: 0, polls: 4 });
  const failed = productionRefreshDashboard({ statusReads: [{ id: REFRESH_ACCEPTED, status: 'failed' }] });
  await assert.rejects(runner.waitForProductionUpdateStartupRefresh(failed.dashboard, failed.clock),
    { updateStage: 'restart_startup_refresh_failed' });
});

test('v6 requires three usage and quota occurrences and an unchanged indexed generation on replay', async () => {
  const receipt = { ...REFRESH_TERMINAL, insertedUsageEvents: 0, unchanged: true };
  const valid = productionRefreshDashboard({ statusReads: [receipt] });
  assert.deepEqual(await runner.runProductionUpdateDetailedRefresh(valid.dashboard,
    { ...valid.clock, previousGeneration: REFRESH_GENERATION }), REFRESH_GENERATION);
  for (const patch of [{ quotaOccurrences: 4 }, { usageEvents: 4 }, { insertedUsageEvents: 1 },
    { unchanged: false }, { generationId: 5 }, { generationFingerprint: 'generation-v2-' + 'b'.repeat(64) }]) {
    const invalid = productionRefreshDashboard({ statusReads: [{ ...receipt, ...patch }] });
    await assert.rejects(runner.runProductionUpdateDetailedRefresh(invalid.dashboard,
      { ...invalid.clock, previousGeneration: REFRESH_GENERATION }), { updateStage: 'restart_refresh_index_result' });
    assert.equal(invalid.counts().clicks, 1);
  }
  const activityAlreadyIngested = productionRefreshDashboard({ statusReads: [receipt] });
  await assert.rejects(runner.runProductionUpdateDetailedRefresh(activityAlreadyIngested.dashboard, activityAlreadyIngested.clock),
    { updateStage: 'restart_refresh_index_result' });
});

for (const options of [{ clickedStatus: 409 }, { emitClickedRequest: false }])
  test(`v6 fails an unaccepted click despite a competing success (${Object.keys(options)[0]})`, async () => {
    const fixture = productionRefreshDashboard({ ...options,
      statusReads: [{ id: REFRESH_COMPETING, status: 'succeeded', mode: 'detailed' }] });
    await assert.rejects(runner.runProductionUpdateDetailedRefresh(fixture.dashboard, fixture.clock),
      { updateStage: 'restart_refresh_acceptance' });
    assert.deepEqual(fixture.counts(), { clicks: 1, buttonReads: 1, polls: 0 });
    assert.deepEqual(fixture.bodyRequests, []);
    assert.equal(fixture.listeners.size, 0);
  });

for (const [statusReads, updateStage] of [
  [[{ id: REFRESH_COMPETING, status: 'succeeded', mode: 'detailed' }], 'restart_refresh_attempt_replaced'],
  [[{ id: REFRESH_ACCEPTED, status: 'failed', mode: 'detailed' }], 'restart_refresh_failed'],
  [[{ id: REFRESH_ACCEPTED, status: 'running', mode: 'detailed' }], 'restart_refresh_completion'],
]) test(`v6 accepts no terminal substitute and never repeats an accepted POST on ${updateStage}`, async () => {
  const fixture = productionRefreshDashboard({ statusReads });
  await assert.rejects(runner.runProductionUpdateDetailedRefresh(fixture.dashboard, fixture.clock), { updateStage });
  assert.equal(fixture.counts().clicks, 1);
  assert.deepEqual(fixture.bodyRequests, ['clicked']);
  assert.equal(fixture.listeners.size, 0);
});

test('retained-source fixture refuses unsafe directories and never retires a changed usage source', async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'production-retained-refusal-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const codexHome = join(directory, 'codex'), sessions = join(codexHome, 'sessions'), native = join(directory, 'native');
  await mkdir(codexHome, { mode: 0o700 }); await mkdir(sessions, { mode: 0o700 });
  await chmod(sessions, 0o755);
  await assert.rejects(runner.seedProductionUpdateRetainedNativeState(native, codexHome, currentIndex, ingestLocalUnifiedIndexIncrement),
    error => error.updateStage === 'predecessor_fixture_location');
  await assert.rejects(lstat(native), { code: 'ENOENT' });
  await chmod(sessions, 0o700);
  let changed;
  await assert.rejects(runner.seedProductionUpdateRetainedNativeState(native, codexHome, currentIndex, async options => {
    const result = await ingestLocalUnifiedIndexIncrement(options);
    changed = join(sessions, (await readdir(sessions)).find(name => name.includes('11111111')));
    await writeFile(changed, 'changed synthetic source\n');
    return result;
  }), error => error.updateStage === 'predecessor_fixture_source');
  assert.equal(await readFile(changed, 'utf8'), 'changed synthetic source\n');
});

test('predecessor scratch is removed when baseline observation or API admission fails', async t => {
  const good = await predecessorArchiveFixture(t);
  const interrupted = new Error('synthetic baseline interruption');
  await assert.rejects(runner.withProductionUpdatePredecessorIndex(good.input, good.app, async () => { throw interrupted; }),
    error => error === interrupted);
  assert.deepEqual(await scratchNames(good.directory), []);
  const missing = await predecessorArchiveFixture(t, { source: 'export const openLocalUnifiedIndex = () => {};' });
  await assert.rejects(runner.withProductionUpdatePredecessorIndex(missing.input, missing.app, () => assert.fail('not admitted')),
    error => error.updateStage === 'predecessor_fixture_api');
  assert.deepEqual(await scratchNames(missing.directory), []);
  const compatibility = await predecessorArchiveFixture(t, {
    source: fixtureIndexSource.replace('export const readLocalUnifiedIndexCompatibility = () => {};\n', ''),
  });
  await assert.rejects(runner.withProductionUpdatePredecessorIndex({ ...compatibility.input,
    schemaVersion: 'tibotattle-production-electron-update-intake-v3' }, compatibility.app, () => assert.fail('not admitted')),
  error => error.updateStage === 'predecessor_fixture_api');
  assert.deepEqual(await scratchNames(compatibility.directory), []);
  const dependency = await predecessorArchiveFixture(t, { source: "import './absent.js';\n" + fixtureIndexSource });
  await assert.rejects(runner.withProductionUpdatePredecessorIndex(dependency.input, dependency.app, () => assert.fail('not admitted')),
    { code: 'ERR_MODULE_NOT_FOUND' });
  assert.deepEqual(await scratchNames(dependency.directory), []);
});

test('predecessor extraction refuses digest drift, linked paths, archive links and writable scratch parents', async t => {
  const fixture = await predecessorArchiveFixture(t);
  const callback = () => assert.fail('unsafe predecessor must never be imported');
  await assert.rejects(runner.withProductionUpdatePredecessorIndex({ ...fixture.input, predecessorAsarSha256: '0'.repeat(64) }, fixture.app, callback),
    error => error.updateStage === 'predecessor_asar');
  assert.deepEqual(await scratchNames(fixture.directory), []);
  const linked = join(fixture.directory, 'linked'); await symlink(fixture.directory, linked);
  await assert.rejects(runner.withProductionUpdatePredecessorIndex({ ...fixture.input, directory: linked }, fixture.app, callback),
    error => error.updateStage === 'unsafe_path');
  await chmod(fixture.directory, 0o777);
  try {
    await assert.rejects(runner.withProductionUpdatePredecessorIndex(fixture.input, fixture.app, callback),
      error => error.updateStage === 'predecessor_fixture_location');
  } finally { await chmod(fixture.directory, 0o700); }
  const archiveLink = await predecessorArchiveFixture(t, { link: true });
  await assert.rejects(runner.withProductionUpdatePredecessorIndex(archiveLink.input, archiveLink.app, callback),
    error => error.updateStage === 'predecessor_fixture_archive');
  assert.deepEqual(await scratchNames(archiveLink.directory), []);
});

const successorPid = 200, successorCommand = '/synthetic/TiboTattle.app/Contents/MacOS/TiboTattle';
const successorStartedAt = 'Mon Oct 12 01:02:03 2026';
const successorFingerprint = successorCommand + '\n' + successorStartedAt;
const successorProcess = () => [{ pid: successorPid, command: successorCommand, startedAt: successorStartedAt }];
const predecessorCompatibility = { applicationId: 1431131465, userVersion: 11, formatUserVersion: 11,
  minimumReaderUserVersion: 11, minimumWriterUserVersion: 11, metadataPresent: true,
  metadataPartial: false, metadataMalformed: false };
function newerStateError(patch = {}) {
  return Object.assign(new Error('local_unified_index_schema_newer'), { code: 'local_unified_index_schema_newer',
    compatibility: { accessMode: 'read', supportedUserVersion: 11, databaseUserVersion: 14, formatUserVersion: 14,
      minimumReaderUserVersion: 14, minimumWriterUserVersion: 14, requiredUserVersion: 14, ...patch } });
}
function predecessorProbe({ compatibility = predecessorCompatibility, schema = 'local-unified-index-v2', integrity = 'ok' } = {}) {
  const observations = { opens: [], closes: 0 };
  return { observations,
    openLocalUnifiedIndex(_path, options) {
      observations.opens.push(options);
      return { close() { observations.closes++; }, prepare(sql) {
        if (sql === "SELECT value FROM meta WHERE key = 'schema_version'") return { get: () => ({ value: schema }) };
        assert.equal(sql, 'PRAGMA quick_check');
        return { get: () => ({ quick_check: integrity }) };
      } };
    },
    readLocalUnifiedIndexCompatibility() { return compatibility; },
  };
}
async function successorStateFixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'production-successor-state-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stateRoot = join(directory, 'synthetic-state');
  const before = await seedSignedReplacementNativeState(stateRoot, join(directory, 'synthetic-codex'));
  return { stateRoot, before, database: join(stateRoot, 'local-unified-index-v1.sqlite') };
}

test('only exact predecessor v11 with intact compatibility metadata is pending, through read-only handles', async () => {
  const predecessor = predecessorProbe();
  assert.equal(await runner.readProductionUpdateSuccessorState('/synthetic/state', predecessor), null);
  assert.deepEqual(predecessor.observations, { opens: [{ readOnly: true }], closes: 1 });
  for (const patch of [{ applicationId: 0 }, { userVersion: 10 }, { userVersion: 12 }, { formatUserVersion: 10 },
    { minimumReaderUserVersion: 10 }, { minimumWriterUserVersion: 12 }, { metadataPresent: false },
    { metadataPartial: true }, { metadataMalformed: true }]) {
    const bad = predecessorProbe({ compatibility: { ...predecessorCompatibility, ...patch } });
    await assert.rejects(runner.readProductionUpdateSuccessorState('/synthetic/state', bad),
      error => error.updateStage === 'successor_state_schema');
    assert.equal(bad.observations.closes, 1);
  }
  await assert.rejects(runner.readProductionUpdateSuccessorState('/synthetic/state', predecessorProbe({ schema: 'unknown' })),
    error => error.updateStage === 'successor_state_schema');
  await assert.rejects(runner.readProductionUpdateSuccessorState('/synthetic/state', predecessorProbe({ integrity: 'private corruption detail' })),
    error => error.message === 'SIGNED_PRODUCTION_UPDATE_REFUSED' && error.updateStage === 'successor_state_database_integrity');
});

test('v9 reads the retained format 14 without rewriting it and rejects inconsistent metadata', async t => {
  const { stateRoot, before, database } = await successorStateFixture(t);
  const bytesBefore = await readFile(database);
  let identities = 0;
  const state = await runner.waitForProductionUpdateSuccessorState({ stateRoot, predecessorIndex: currentIndex,
    predecessorUserVersion: 14, successorPid, successorFingerprint }, {
    readProcesses: () => { identities++; return successorProcess(); },
    sleep: () => assert.fail('format 14 is already readable'),
  });
  assert.deepEqual(state, before);
  assert.equal(identities, 2);
  assert.deepEqual(await readFile(database), bytesBefore);
  for (const patch of [{ userVersion: 12 }, { formatUserVersion: 12 }, { minimumReaderUserVersion: 12 },
    { minimumWriterUserVersion: 12 }, { metadataPresent: false }, { metadataPartial: true }, { metadataMalformed: true }]) {
    const bad = predecessorProbe({ compatibility: { ...predecessorCompatibility, userVersion: 14, formatUserVersion: 14,
      minimumReaderUserVersion: 14, minimumWriterUserVersion: 14, ...patch } });
    await assert.rejects(runner.readProductionUpdateSuccessorState(stateRoot, bad, 14),
      error => error.updateStage === 'successor_state_schema');
    assert.equal(bad.observations.closes, 1);
  }
  await assert.rejects(runner.readProductionUpdateSuccessorState(stateRoot, {
    openLocalUnifiedIndex() { throw newerStateError({ supportedUserVersion: 14 }); },
  }, 14), error => error.updateStage === 'successor_state_schema');
});

test('v8 waits on format 12 and verifies exact format 14 through both process-identity checks', async t => {
  const { stateRoot, before, database } = await successorStateFixture(t), bytesBefore = await readFile(database);
  let identities = 0;
  const pending = predecessorProbe({ compatibility: { ...predecessorCompatibility,
    userVersion: 12, formatUserVersion: 12, minimumReaderUserVersion: 12, minimumWriterUserVersion: 12 } });
  assert.equal(await runner.readProductionUpdateSuccessorState(stateRoot, pending, 12), null);
  assert.equal(pending.observations.closes, 1);
  const predecessorIndex = { openLocalUnifiedIndex() { throw newerStateError({ supportedUserVersion: 12 }); } };
  const state = await runner.waitForProductionUpdateSuccessorState({ stateRoot, predecessorIndex,
    predecessorUserVersion: 12, successorPid, successorFingerprint }, {
    readProcesses: () => { identities++; return successorProcess(); },
    sleep: () => assert.fail('format 14 is already readable'),
  });
  assert.deepEqual(state, before);
  assert.equal(identities, 2);
  assert.deepEqual(await readFile(database), bytesBefore);
  for (const predecessorUserVersion of [10, 11, 13, '12', null]) {
    await assert.rejects(runner.readProductionUpdateSuccessorState(stateRoot, currentIndex, predecessorUserVersion),
      error => error.updateStage === 'successor_state_schema');
  }
  for (const patch of [{ userVersion: 11 }, { formatUserVersion: 11 }, { minimumReaderUserVersion: 11 },
    { minimumWriterUserVersion: 11 }, { metadataPresent: false }, { metadataPartial: true }, { metadataMalformed: true }]) {
    const bad = predecessorProbe({ compatibility: { ...predecessorCompatibility, userVersion: 12, formatUserVersion: 12,
      minimumReaderUserVersion: 12, minimumWriterUserVersion: 12, ...patch } });
    await assert.rejects(runner.readProductionUpdateSuccessorState(stateRoot, bad, 12),
      error => error.updateStage === 'successor_state_schema');
    assert.equal(bad.observations.closes, 1);
  }
  await assert.rejects(runner.readProductionUpdateSuccessorState(stateRoot, { openLocalUnifiedIndex() { throw newerStateError(); } }, 12),
    error => error.updateStage === 'successor_state_schema');
});

test('successor readiness waits for v11 pending admission then returns real current state without writing', async t => {
  const { stateRoot, before, database } = await successorStateFixture(t), bytesBefore = await readFile(database);
  const pending = predecessorProbe();
  let elapsed = 0, probes = 0, identityChecks = 0;
  const stages = [];
  const predecessorIndex = { ...pending, openLocalUnifiedIndex(path, options) {
    if (++probes < 3) return pending.openLocalUnifiedIndex(path, options);
    assert.deepEqual(options, { readOnly: true }); throw newerStateError();
  } };
  const state = await runner.waitForProductionUpdateSuccessorState({ stateRoot, predecessorIndex, successorPid, successorFingerprint }, {
    now: () => elapsed, sleep: async milliseconds => { elapsed += milliseconds; assert.deepEqual(await readFile(database), bytesBefore); },
    readProcesses: identity => { identityChecks++; assert.equal(identity.get(successorPid), successorFingerprint); return successorProcess(); },
    onStage: stage => stages.push(stage),
  });
  assert.deepEqual(state, before);
  assert.equal(probes, 3);
  assert.equal(identityChecks, 6);
  assert.equal(elapsed, 600);
  assert.equal(stages.filter(stage => stage === 'successor_state_readiness').length, 2);
  assert.deepEqual(await readFile(database), bytesBefore);
});

test('endless v11 remains pending until the fixed timeout and never becomes acceptance', async () => {
  let elapsed = 0, probes = 0;
  await assert.rejects(runner.waitForProductionUpdateSuccessorState({ stateRoot: '/synthetic/state', successorPid, successorFingerprint }, {
    now: () => elapsed, sleep: async milliseconds => { elapsed += milliseconds; }, readProcesses: successorProcess,
    readState: async () => { probes++; return null; },
  }), error => error.message === 'SIGNED_PRODUCTION_UPDATE_REFUSED' && error.updateStage === 'successor_state_timeout');
  assert.equal(elapsed, 120000);
  assert.equal(probes, 400);
});

test('dead, replaced or unidentifiable successor processes fail before another state observation', async () => {
  for (const replacement of [[], [{ pid: successorPid, command: successorCommand, startedAt: 'different start' }],
    [{ pid: successorPid, command: '/synthetic/replaced-process', startedAt: successorStartedAt }],
    [{ pid: successorPid, command: successorCommand, startedAt: null }]]) {
    let probes = 0, identities = 0;
    await assert.rejects(runner.waitForProductionUpdateSuccessorState({ stateRoot: '/synthetic/state', successorPid, successorFingerprint }, {
      readProcesses: () => ++identities === 1 ? successorProcess() : replacement,
      readState: async () => { probes++; return null; }, sleep: async () => assert.fail('must not wait after identity loss'),
    }), error => error.updateStage === 'successor_state_process_identity');
    assert.equal(probes, 1);
  }
  let reads = 0;
  await assert.rejects(runner.waitForProductionUpdateSuccessorState({ stateRoot: '/synthetic/state', successorPid, successorFingerprint }, {
    readProcesses: () => [], readState: async () => { reads++; return {}; },
  }), error => error.updateStage === 'successor_state_process_identity');
  assert.equal(reads, 0);
  let readyChecks = 0;
  await assert.rejects(runner.waitForProductionUpdateSuccessorState({ stateRoot: '/synthetic/state', successorPid, successorFingerprint }, {
    readProcesses: () => ++readyChecks === 1 ? successorProcess() : [], readState: async () => ({ usageRows: 2 }),
  }), error => error.updateStage === 'successor_state_process_identity');
});

test('malformed current v14 and unknown errors fail immediately without waiting or mutating state', async t => {
  const { stateRoot, database } = await successorStateFixture(t);
  const corrupt = openLocalUnifiedIndex(database, { readOnly: false });
  corrupt.prepare("UPDATE meta SET value = 'unknown' WHERE key = 'schema_version'").run(); corrupt.close();
  const bytesBefore = await readFile(database);
  let probes = 0;
  await assert.rejects(runner.waitForProductionUpdateSuccessorState({ stateRoot, successorPid, successorFingerprint,
    predecessorIndex: { openLocalUnifiedIndex() { probes++; throw newerStateError(); } } }, {
    readProcesses: successorProcess, sleep: async () => assert.fail('current schema errors are terminal'),
  }), error => error.code === 'local_unified_index_schema_invalid');
  assert.equal(probes, 1);
  assert.deepEqual(await readFile(database), bytesBefore);
  for (const error of [newerStateError({ databaseUserVersion: 13 }), newerStateError({ databaseUserVersion: 15 }), newerStateError({ minimumReaderUserVersion: 12 }),
    Object.assign(new Error('private diagnostic'), { code: 'local_unified_index_schema_invalid' })]) {
    await assert.rejects(runner.readProductionUpdateSuccessorState(stateRoot, { openLocalUnifiedIndex() { throw error; } }),
      failure => failure.updateStage === 'successor_state_schema' || failure === error);
  }
});

test('current v14 continuity failures remain fatal after readiness succeeds', async t => {
  const { stateRoot, before, database } = await successorStateFixture(t);
  const writer = openLocalUnifiedIndex(database, { readOnly: false });
  writer.prepare('UPDATE usage_event SET tokens_in_uncached = tokens_in_uncached + 1').run(); writer.close();
  const after = await runner.readProductionUpdateSuccessorState(stateRoot, { openLocalUnifiedIndex() { throw newerStateError(); } });
  assert.deepEqual(after, await readSignedReplacementState(stateRoot));
  assert.throws(() => assertSignedReplacementContinuity(before, after,
    { language: 'es', appearance: 'dark', refreshIntervalSeconds: 900, startAtLogin: false },
    { enabled: false, transportStatus: 'off', noticeDue: false, basis: 'legacy_preserved' }),
  error => runner.productionUpdateFailureStage(error, 'successor_continuity') === 'successor_continuity_retained_state_changed');
});
