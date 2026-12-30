import assert from 'node:assert/strict';
import test from 'node:test';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { createHash } from 'node:crypto';
import {
  WINDOWS_FINAL_UPGRADE_PREDECESSOR as predecessor, WINDOWS_FINAL_UPGRADE_PREDECESSOR_V2 as currentPredecessor,
  WINDOWS_FINAL_UPGRADE_PREDECESSOR_V3 as predecessor029, WINDOWS_FINAL_UPGRADE_PREDECESSOR_V4 as predecessor030,
  WINDOWS_FINAL_UPGRADE_PREDECESSOR_V5 as predecessor031,
  WINDOWS_FINAL_UPGRADE_PREDECESSOR_V6 as predecessor032,
  WINDOWS_FINAL_UPGRADE_PREDECESSOR_V7 as predecessor033,
  WINDOWS_FINAL_UPGRADE_PREDECESSOR_V8 as predecessor034,
  WINDOWS_FINAL_UPGRADE_PREDECESSOR_V9 as predecessor036,
  windowsFinalUpgradePredecessorFile, validateWindowsFinalUpgradePair,
  validateWindowsFinalUpgradePredecessor, parseWindowsFinalUpgradeMode, resolveWindowsFinalUpgradeSuccessor,
  validateWindowsFinalUpgradePredecessorManifest, snapshotWindowsFinalUpgradeProfile,
  runWindowsFinalUpgradeContinuity, runWindowsFinalUpgrade,
} from '../scripts/smoke-electron-windows-final-upgrade.mjs';
import { WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS as performanceContracts }
  from '../scripts/smoke-electron-windows-normal-candidate.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const oldRevision = predecessor.sourceRevision, newRevision = 'a'.repeat(40);
const oldIdentity = { sourceRevision: oldRevision, target: 'win32-x64',
  artifactSha256: 'b'.repeat(64), executableSha256: 'c'.repeat(64),
  native: { windowsFilesystemSha256: 'd'.repeat(64), keytarSha256: 'e'.repeat(64) } };
const newIdentity = { ...oldIdentity, sourceRevision: newRevision, artifactSha256: 'f'.repeat(64) };
const expectedJourney = { dashboardRendered: true, localRefreshObserved: true,
  localRefreshTerminal: 'succeeded', syntheticIngestionVerified: true,
  projectsAndThreadsVerified: true, sharingOptOutRetained: true, settingsPersisted: true, cleanQuit: true };
function fixture(overrides = {}, { selectedPredecessor = predecessor,
  version = '0.1.27', buildNumber = '2026100301' } = {}) {
  const calls = [], contracts = [], profile = { root: String.raw`C:\owned\profile` }, seed = {};
  let replaced = false, snapshots = 0;
  const candidateState = { quiescent: true, tracked: null };
  const selectedOldIdentity = selectedPredecessor === predecessor ? oldIdentity
    : { ...oldIdentity, sourceRevision: selectedPredecessor.sourceRevision };
  const previous = { sourceRevision: selectedPredecessor.sourceRevision, version: selectedPredecessor.version,
    installerSha256: selectedPredecessor.installerSha256, expectedAsarSha256: oldIdentity.artifactSha256,
    expectedExecutableSha256: oldIdentity.executableSha256 };
  const candidate = { sourceRevision: newRevision, version, buildNumber, expectedAsarSha256: newIdentity.artifactSha256,
    expectedExecutableSha256: newIdentity.executableSha256 };
  const deps = {
    verifyPackage: async options => {
      calls.push(`verify:${options.sourceRevision === selectedPredecessor.sourceRevision ? 'old' : 'new'}`);
      assert.equal(options.sourceRevision, replaced ? newRevision : selectedPredecessor.sourceRevision);
      return replaced ? newIdentity : selectedOldIdentity;
    },
    launchJourney: async options => {
      assert.equal(options.profile, profile);
      calls.push(`launch:${options.changeSettings ? 'seed' : 'retained'}`);
      contracts.push(options.performanceContract);
      candidateState.quiescent = true;
      candidateState.tracked = [{ pid: replaced ? 201 : 101, creation: 'old-main' },
        { pid: replaced ? 202 : 102, creation: 'old-companion' }];
      return { ...expectedJourney };
    },
    verifyOptOut: async selected => { assert.equal(selected, seed); calls.push('optout'); return true; },
    processAbsence: async options => {
      assert.equal(options.tracked, candidateState.tracked);
      assert.equal(options.tracked.length, 2); calls.push('absence');
    },
    snapshotProfile: async selected => {
      assert.equal(selected, profile.root); snapshots += 1; calls.push('snapshot');
      return { sha256: '1'.repeat(64), entries: 9, bytes: 4000 };
    },
    ...overrides,
  };
  return { calls, contracts, candidateState, deps, snapshots: () => snapshots,
    input: { previous, candidate, predecessorIntake: selectedPredecessor,
      appPath: String.raw`C:\owned\app\TiboTattle.exe`, profile, seed,
      environment: {}, candidateState, replaceInstaller: async () => {
        assert.equal(candidateState.quiescent, true); calls.push('replace'); replaced = true;
      } } };
}

test('only the explicitly allocated signed successor identities select final upgrade receipts', () => {
  const historical = { version: '0.1.27', buildNumber: '2026100301' };
  const replacement = { version: '0.1.28', buildNumber: '2026100901' };
  const terra = { version: '0.1.29', buildNumber: '2026102601' };
  assert.deepEqual(resolveWindowsFinalUpgradeSuccessor(terra), { ...terra, receiptSchema: 'tibotattle-windows-final-upgrade-v3' });
  assert.deepEqual(resolveWindowsFinalUpgradeSuccessor(historical), { ...historical, receiptSchema: 'tibotattle-windows-final-upgrade-v1' });
  assert.deepEqual(resolveWindowsFinalUpgradeSuccessor(replacement), { ...replacement, receiptSchema: 'tibotattle-windows-final-upgrade-v2' });
  for (const value of [{}, { version: '0.1.28' }, { version: '0.1.27', buildNumber: replacement.buildNumber },
    { version: '0.1.28', buildNumber: historical.buildNumber }, { version: '0.1.28', buildNumber: '2026100902' },
    { version: '0.1.26', buildNumber: '2026092701' }, { version: '0.1.29', buildNumber: replacement.buildNumber },
    { version: 'toString', buildNumber: replacement.buildNumber }, { ...replacement, buildNumber: 2026100901 }]) {
    assert.throws(() => resolveWindowsFinalUpgradeSuccessor(value), /SUCCESSOR_INTAKE_INVALID/u);
  }
});

test('upgrade mode is explicit and preserves empty historical clean/diagnostic intakes', () => {
  assert.equal(parseWindowsFinalUpgradeMode({}), null);
  assert.equal(parseWindowsFinalUpgradeMode({ qualifyInstalled: 'true', qualifyUpgrade: 'false', predecessorIntake: '' }), null);
  assert.equal(parseWindowsFinalUpgradeMode({ qualifyInstalled: 'true', qualifyUpgrade: 'true', predecessorIntake: JSON.stringify(predecessor) }), predecessor);
  for (const value of [
    { qualifyInstalled: 'false', qualifyUpgrade: 'true', predecessorIntake: JSON.stringify(predecessor) },
    { qualifyInstalled: 'true', qualifyUpgrade: 'false', predecessorIntake: JSON.stringify(predecessor) },
    { qualifyInstalled: 'true', qualifyUpgrade: 'true', predecessorIntake: '{}' },
    { qualifyInstalled: 'true', qualifyUpgrade: 'true', predecessorIntake: 'x'.repeat(4097) },
    { qualifyInstalled: 'true', qualifyUpgrade: 'yes' },
  ]) assert.throws(() => parseWindowsFinalUpgradeMode(value), /ELECTRON_WINDOWS_FINAL_UPGRADE_/u);
});

test('predecessor intake admits only exact reviewed published identity and no caller URLs', () => {
  assert.equal(validateWindowsFinalUpgradePredecessor({ ...predecessor }), predecessor);
  for (const key of Object.keys(predecessor)) {
    const value = { ...predecessor }; delete value[key];
    assert.throws(() => validateWindowsFinalUpgradePredecessor(value), /PREDECESSOR_INTAKE_INVALID/u);
    assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor, [key]: 'changed' }), /PREDECESSOR_INTAKE_INVALID/u);
  }
  assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor, url: 'https://example.invalid' }), /PREDECESSOR_INTAKE_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(Buffer.from('{}'), predecessor), /PREDECESSOR_MANIFEST_INVALID/u);
});

test('029 selects only the pinned published 028 predecessor and preserves older pairs', async () => {
  const terra = { version: '0.1.29', buildNumber: '2026102601' };
  for (const selected of [predecessor, currentPredecessor]) {
    assert.equal(validateWindowsFinalUpgradePredecessor({ ...selected }), selected);
    assert.equal(parseWindowsFinalUpgradeMode({ qualifyInstalled: 'true', qualifyUpgrade: 'true',
      predecessorIntake: JSON.stringify(selected) }), selected);
    assert.equal(windowsFinalUpgradePredecessorFile(selected), `TiboTattle-${selected.version}-Windows-x64.exe`);
    for (const key of Object.keys(selected)) {
      const missing = { ...selected }; delete missing[key];
      assert.throws(() => validateWindowsFinalUpgradePredecessor(missing), /PREDECESSOR_INTAKE_INVALID/u);
      assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...selected, [key]: 'changed' }), /PREDECESSOR_INTAKE_INVALID/u);
    }
    assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...selected, url: 'https://example.invalid' }), /PREDECESSOR_INTAKE_INVALID/u);
  }
  assert.equal(validateWindowsFinalUpgradePair(currentPredecessor, terra).receiptSchema, 'tibotattle-windows-final-upgrade-v3');
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor, terra), /PAIR_INVALID/u);
  for (const candidate of [{ version: '0.1.27', buildNumber: '2026100301' }, { version: '0.1.28', buildNumber: '2026100901' }]) {
    assert.equal(validateWindowsFinalUpgradePair(predecessor, candidate).version, candidate.version);
    assert.throws(() => validateWindowsFinalUpgradePair(currentPredecessor, candidate), /PAIR_INVALID/u);
  }
  for (const patch of [{ version: '0.1.30' }, { buildNumber: '2026102602' }, { buildNumber: 2026102601 }]) {
    assert.throws(() => validateWindowsFinalUpgradePair(currentPredecessor, { ...terra, ...patch }), /SUCCESSOR_INTAKE_INVALID/u);
  }
  // Retain the exact published manifest bytes; serializing the object would
  // change the digest and cannot stand in for immutable public evidence.
  const bytes = await readFile(new URL('./fixtures/releases/v0.1.28/release-manifest.json', import.meta.url));
  assert.equal(sha(bytes), currentPredecessor.manifestSha256);
  assert.equal(validateWindowsFinalUpgradePredecessorManifest(bytes, { ...currentPredecessor }).version, '0.1.28');
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(bytes, predecessor), /PREDECESSOR_MANIFEST_INVALID/u);
  const altered = Buffer.from(bytes); altered[100] ^= 1;
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(altered, currentPredecessor), /PREDECESSOR_MANIFEST_INVALID/u);
});

test('030 accepts only the immutable 029 manifest and its exact successor build', async () => {
  const successor = { version: '0.1.30', buildNumber: '2026112101' };
  assert.deepEqual(resolveWindowsFinalUpgradeSuccessor(successor), {
    ...successor, receiptSchema: 'tibotattle-windows-final-upgrade-v4',
  });
  const manifest = await readFile(new URL('./fixtures/releases/v0.1.29/release-manifest.json', import.meta.url));
  assert.equal(sha(manifest), predecessor029.manifestSha256);
  assert.equal(validateWindowsFinalUpgradePredecessorManifest(manifest, { ...predecessor029 }).version, '0.1.29');
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(manifest, currentPredecessor), /PREDECESSOR_MANIFEST_INVALID/u);
  const altered = Buffer.from(manifest);
  altered[100] ^= 1;
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(altered, predecessor029), /PREDECESSOR_MANIFEST_INVALID/u);
  assert.equal(windowsFinalUpgradePredecessorFile(predecessor029), 'TiboTattle-0.1.29-Windows-x64.exe');
  assert.equal(parseWindowsFinalUpgradeMode({ qualifyInstalled: 'true', qualifyUpgrade: 'true',
    predecessorIntake: JSON.stringify(predecessor029) }), predecessor029);
  assert.equal(validateWindowsFinalUpgradePair(predecessor029, successor).version, successor.version);
  for (const prior of [predecessor, currentPredecessor]) {
    assert.throws(() => validateWindowsFinalUpgradePair(prior, successor), /PAIR_INVALID/u);
  }
  const historicalSuccessor = { version: '0.1.29', buildNumber: '2026102601' };
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor029, historicalSuccessor), /PAIR_INVALID/u);
  for (const patch of [{ buildNumber: historicalSuccessor.buildNumber }, { buildNumber: '2026112102' },
    { buildNumber: 2026112101 }, { version: '0.1.31' }]) {
    assert.throws(() => validateWindowsFinalUpgradePair(predecessor029, { ...successor, ...patch }), /SUCCESSOR_INTAKE_INVALID/u);
  }
  assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor029, installerSha256: '0'.repeat(64) }), /PREDECESSOR_INTAKE_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor029, url: 'https://example.invalid/' }), /PREDECESSOR_INTAKE_INVALID/u);
});

test('031 accepts only the immutable 030 manifest and its exact successor build', async () => {
  const successor = { version: '0.1.31', buildNumber: '2026112701' };
  assert.deepEqual(validateWindowsFinalUpgradePair(predecessor030, successor), {
    ...successor, receiptSchema: 'tibotattle-windows-final-upgrade-v5',
  });
  assert.equal(parseWindowsFinalUpgradeMode({ qualifyInstalled: 'true', qualifyUpgrade: 'true',
    predecessorIntake: JSON.stringify(predecessor030) }), predecessor030);
  assert.equal(windowsFinalUpgradePredecessorFile(predecessor030), 'TiboTattle-0.1.30-Windows-x64.exe');

  const manifest = await readFile(new URL('./fixtures/releases/v0.1.30/release-manifest.json', import.meta.url));
  const historical = await readFile(new URL('./fixtures/releases/v0.1.29/release-manifest.json', import.meta.url));
  assert.equal(sha(manifest), predecessor030.manifestSha256);
  assert.equal(validateWindowsFinalUpgradePredecessorManifest(manifest, { ...predecessor030 }).version, '0.1.30');
  const altered = Buffer.from(manifest);
  altered[100] ^= 1;
  for (const bytes of [historical, altered, manifest.subarray(0, -1)]) {
    assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(bytes, predecessor030), /PREDECESSOR_MANIFEST_INVALID/u);
  }
  for (const key of Object.keys(predecessor030)) {
    const missing = { ...predecessor030 };
    delete missing[key];
    assert.throws(() => validateWindowsFinalUpgradePredecessor(missing), /PREDECESSOR_INTAKE_INVALID/u);
    assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor030, [key]: 'changed' }), /PREDECESSOR_INTAKE_INVALID/u);
  }
  assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor030, url: 'https://example.invalid/' }),
    /PREDECESSOR_INTAKE_INVALID/u);
  for (const prior of [predecessor, currentPredecessor, predecessor029]) {
    assert.throws(() => validateWindowsFinalUpgradePair(prior, successor), /PAIR_INVALID/u);
  }
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor030, { version: '0.1.30', buildNumber: '2026112101' }),
    /PAIR_INVALID/u);
  for (const buildNumber of [undefined, '2026112101', '2026112702', 2026112701]) {
    assert.throws(() => validateWindowsFinalUpgradePair(predecessor030, { ...successor, buildNumber }),
      /SUCCESSOR_INTAKE_INVALID/u);
  }
});

test('032 admits only its exact build and the immutable 031 predecessor', async () => {
  const successor = { version: '0.1.32', buildNumber: '2026121101' };
  assert.deepEqual(validateWindowsFinalUpgradePair(predecessor031, successor), {
    ...successor, receiptSchema: 'tibotattle-windows-final-upgrade-v6',
  });
  assert.equal(parseWindowsFinalUpgradeMode({ qualifyInstalled: 'true', qualifyUpgrade: 'true',
    predecessorIntake: JSON.stringify(predecessor031) }), predecessor031);
  assert.equal(windowsFinalUpgradePredecessorFile(predecessor031), 'TiboTattle-0.1.31-Windows-x64.exe');

  const manifest = await readFile(new URL('./fixtures/releases/v0.1.31/release-manifest.json', import.meta.url));
  const priorManifest = await readFile(new URL('./fixtures/releases/v0.1.30/release-manifest.json', import.meta.url));
  assert.equal(validateWindowsFinalUpgradePredecessorManifest(manifest, predecessor031), predecessor031);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(priorManifest, predecessor031), /PREDECESSOR_MANIFEST_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(manifest.subarray(0, -1), predecessor031), /PREDECESSOR_MANIFEST_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor031, sourceRevision: newRevision }), /PREDECESSOR_INTAKE_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor030, successor), /PAIR_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor031, { version: '0.1.31', buildNumber: '2026112701' }), /PAIR_INVALID/u);
  for (const buildNumber of ['2026112701', '2026121102', 2026121101]) {
    assert.throws(() => validateWindowsFinalUpgradePair(predecessor031, { ...successor, buildNumber }), /SUCCESSOR_INTAKE_INVALID/u);
  }
});

test('033 admits only its exact build and the immutable 032 predecessor', async () => {
  const successor = { version: '0.1.33', buildNumber: '2026122001' };
  assert.deepEqual(validateWindowsFinalUpgradePair(predecessor032, successor), {
    ...successor, receiptSchema: 'tibotattle-windows-final-upgrade-v7',
  });
  assert.equal(parseWindowsFinalUpgradeMode({ qualifyInstalled: 'true', qualifyUpgrade: 'true',
    predecessorIntake: JSON.stringify(predecessor032) }), predecessor032);
  assert.equal(windowsFinalUpgradePredecessorFile(predecessor032), 'TiboTattle-0.1.32-Windows-x64.exe');

  const manifest = await readFile(new URL('./fixtures/releases/v0.1.32/release-manifest.json', import.meta.url));
  const priorManifest = await readFile(new URL('./fixtures/releases/v0.1.31/release-manifest.json', import.meta.url));
  assert.equal(validateWindowsFinalUpgradePredecessorManifest(manifest, predecessor032), predecessor032);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(priorManifest, predecessor032), /PREDECESSOR_MANIFEST_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(manifest.subarray(0, -1), predecessor032), /PREDECESSOR_MANIFEST_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor032, sourceRevision: newRevision }), /PREDECESSOR_INTAKE_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor031, successor), /PAIR_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor032, { version: '0.1.32', buildNumber: '2026121101' }), /PAIR_INVALID/u);
  for (const buildNumber of ['2026121101', '2026122002', 2026122001]) {
    assert.throws(() => validateWindowsFinalUpgradePair(predecessor032, { ...successor, buildNumber }), /SUCCESSOR_INTAKE_INVALID/u);
  }
});

test('034 admits only its exact build and the immutable 033 predecessor', async () => {
  const successor = { version: '0.1.34', buildNumber: '2026122101' };
  assert.deepEqual(validateWindowsFinalUpgradePair(predecessor033, successor), {
    ...successor, receiptSchema: 'tibotattle-windows-final-upgrade-v8',
  });
  assert.equal(parseWindowsFinalUpgradeMode({ qualifyInstalled: 'true', qualifyUpgrade: 'true',
    predecessorIntake: JSON.stringify(predecessor033) }), predecessor033);
  assert.equal(windowsFinalUpgradePredecessorFile(predecessor033), 'TiboTattle-0.1.33-Windows-x64.exe');
  const manifest = await readFile(new URL('./fixtures/releases/v0.1.33/release-manifest.json', import.meta.url));
  const prior = await readFile(new URL('./fixtures/releases/v0.1.32/release-manifest.json', import.meta.url));
  assert.equal(validateWindowsFinalUpgradePredecessorManifest(manifest, predecessor033), predecessor033);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(prior, predecessor033), /PREDECESSOR_MANIFEST_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(manifest.subarray(0, -1), predecessor033), /PREDECESSOR_MANIFEST_INVALID/u);
  for (const override of [{ sourceRevision: newRevision }, { installerSha256: 'f'.repeat(64) },
    { installerBytes: 1 }, { extra: true }]) {
    assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor033, ...override }), /PREDECESSOR_INTAKE_INVALID/u);
  }
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor032, successor), /PAIR_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor033, { version: '0.1.33', buildNumber: '2026122001' }), /PAIR_INVALID/u);
  for (const buildNumber of ['2026122001', '2026122102', 2026122101]) {
    assert.throws(() => validateWindowsFinalUpgradePair(predecessor033, { ...successor, buildNumber }), /SUCCESSOR_INTAKE_INVALID/u);
  }
});

test('035 admits only its exact build and the immutable 034 predecessor', async () => {
  const successor = { version: '0.1.35', buildNumber: '2026122701' };
  assert.deepEqual(validateWindowsFinalUpgradePair(predecessor034, successor), {
    ...successor, receiptSchema: 'tibotattle-windows-final-upgrade-v9',
  });
  assert.equal(parseWindowsFinalUpgradeMode({ qualifyInstalled: 'true', qualifyUpgrade: 'true',
    predecessorIntake: JSON.stringify(predecessor034) }), predecessor034);
  assert.equal(windowsFinalUpgradePredecessorFile(predecessor034), 'TiboTattle-0.1.34-Windows-x64.exe');
  const manifest = await readFile(new URL('./fixtures/releases/v0.1.34/release-manifest.json', import.meta.url));
  const prior = await readFile(new URL('./fixtures/releases/v0.1.32/release-manifest.json', import.meta.url));
  assert.equal(validateWindowsFinalUpgradePredecessorManifest(manifest, predecessor034), predecessor034);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(prior, predecessor034), /PREDECESSOR_MANIFEST_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(manifest.subarray(0, -1), predecessor034), /PREDECESSOR_MANIFEST_INVALID/u);
  for (const override of [{ sourceRevision: newRevision }, { installerSha256: 'f'.repeat(64) },
    { installerBytes: 1 }, { extra: true }]) {
    assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor034, ...override }), /PREDECESSOR_INTAKE_INVALID/u);
  }
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor033, successor), /PAIR_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor034, { version: '0.1.34', buildNumber: '2026122101' }), /PAIR_INVALID/u);
  for (const buildNumber of ['2026122101', '2026122702', 2026122701]) {
    assert.throws(() => validateWindowsFinalUpgradePair(predecessor034, { ...successor, buildNumber }), /SUCCESSOR_INTAKE_INVALID/u);
  }
});

test('036 admits only its exact build and the immutable 034 predecessor', async () => {
  const successor = { version: '0.1.36', buildNumber: '2026122801' };
  assert.deepEqual(validateWindowsFinalUpgradePair(predecessor034, successor), {
    ...successor, receiptSchema: 'tibotattle-windows-final-upgrade-v10',
  });
  assert.equal(parseWindowsFinalUpgradeMode({ qualifyInstalled: 'true', qualifyUpgrade: 'true',
    predecessorIntake: JSON.stringify(predecessor034) }), predecessor034);
  assert.equal(windowsFinalUpgradePredecessorFile(predecessor034), 'TiboTattle-0.1.34-Windows-x64.exe');
  const manifest = await readFile(new URL('./fixtures/releases/v0.1.34/release-manifest.json', import.meta.url));
  const prior = await readFile(new URL('./fixtures/releases/v0.1.32/release-manifest.json', import.meta.url));
  assert.equal(validateWindowsFinalUpgradePredecessorManifest(manifest, predecessor034), predecessor034);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(prior, predecessor034), /PREDECESSOR_MANIFEST_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(manifest.subarray(0, -1), predecessor034), /PREDECESSOR_MANIFEST_INVALID/u);
  for (const override of [{ sourceRevision: newRevision }, { installerSha256: 'f'.repeat(64) },
    { installerBytes: 1 }, { extra: true }]) {
    assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor034, ...override }), /PREDECESSOR_INTAKE_INVALID/u);
  }
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor033, successor), /PAIR_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor034, { version: '0.1.34', buildNumber: '2026122101' }), /PAIR_INVALID/u);
  for (const buildNumber of ['2026122701', '2026122802', 2026122801]) {
    assert.throws(() => validateWindowsFinalUpgradePair(predecessor034, { ...successor, buildNumber }), /SUCCESSOR_INTAKE_INVALID/u);
  }
});

test('037 admits only its exact build and the immutable 036 predecessor', async () => {
  const successor = { version: '0.1.37', buildNumber: '2026123001' };
  assert.deepEqual(validateWindowsFinalUpgradePair(predecessor036, successor), {
    ...successor, receiptSchema: 'tibotattle-windows-final-upgrade-v11',
  });
  assert.equal(parseWindowsFinalUpgradeMode({ qualifyInstalled: 'true', qualifyUpgrade: 'true',
    predecessorIntake: JSON.stringify(predecessor036) }), predecessor036);
  assert.equal(windowsFinalUpgradePredecessorFile(predecessor036), 'TiboTattle-0.1.36-Windows-x64.exe');
  const manifest = await readFile(new URL('./fixtures/releases/v0.1.36/release-manifest.json', import.meta.url));
  const prior = await readFile(new URL('./fixtures/releases/v0.1.34/release-manifest.json', import.meta.url));
  assert.equal(validateWindowsFinalUpgradePredecessorManifest(manifest, predecessor036), predecessor036);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(prior, predecessor036), /PREDECESSOR_MANIFEST_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePredecessorManifest(manifest.subarray(0, -1), predecessor036), /PREDECESSOR_MANIFEST_INVALID/u);
  for (const override of [{ sourceRevision: newRevision }, { installerSha256: 'f'.repeat(64) },
    { installerBytes: 1 }, { extra: true }]) {
    assert.throws(() => validateWindowsFinalUpgradePredecessor({ ...predecessor036, ...override }), /PREDECESSOR_INTAKE_INVALID/u);
  }
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor034, successor), /PAIR_INVALID/u);
  assert.throws(() => validateWindowsFinalUpgradePair(predecessor036, { version: '0.1.36', buildNumber: '2026122801' }), /PAIR_INVALID/u);
  for (const buildNumber of ['2026122801', '2026123002', 2026123001]) {
    assert.throws(() => validateWindowsFinalUpgradePair(predecessor036, { ...successor, buildNumber }), /SUCCESSOR_INTAKE_INVALID/u);
  }
});

test('one profile spans old rendered state, exact replacement and two new runtime launches', async () => {
  const f = fixture(); const receipt = await runWindowsFinalUpgradeContinuity(f.input, f.deps);
  assert.deepEqual(f.calls, ['verify:old', 'launch:seed', 'absence', 'optout', 'verify:old', 'snapshot',
    'replace', 'snapshot', 'verify:new', 'launch:retained', 'absence', 'optout', 'verify:new',
    'launch:retained', 'absence', 'optout', 'verify:new']);
  assert.equal(f.snapshots(), 2, 'byte equality stops before normal runtime migrations');
  assert.equal(receipt.profileUnchangedAcrossInstaller, true);
  assert.equal(receipt.syntheticHistoryRetainedAcrossUpgrade, true);
  assert.equal(receipt.settingsRetainedAcrossUpgrade, true);
  assert.equal(receipt.durableOptOutRetainedAcrossUpgrade, true);
  assert.equal(receipt.successorColdRestart, true);
  assert.equal(receipt.predecessorIdentity, oldIdentity);
  assert.equal(receipt.successorIdentity, newIdentity);
  assert.doesNotMatch(JSON.stringify(receipt), /C:|"pid"|"creation"|old-main|old-companion/u);
});

test('authenticated release pairs select historical and current timing contracts for every launch', async () => {
  for (const [selectedPredecessor, version, buildNumber, predecessorContract, successorContract] of [
    [predecessor, '0.1.27', '2026100301', performanceContracts.historical, performanceContracts.historical],
    [predecessor, '0.1.28', '2026100901', performanceContracts.historical, performanceContracts.historical],
    [currentPredecessor, '0.1.29', '2026102601', performanceContracts.historical, performanceContracts.current],
    [predecessor029, '0.1.30', '2026112101', performanceContracts.current, performanceContracts.current],
    [predecessor030, '0.1.31', '2026112701', performanceContracts.current, performanceContracts.current],
    [predecessor031, '0.1.32', '2026121101', performanceContracts.current, performanceContracts.current],
    [predecessor032, '0.1.33', '2026122001', performanceContracts.current, performanceContracts.current],
    [predecessor033, '0.1.34', '2026122101', performanceContracts.current, performanceContracts.current],
    [predecessor034, '0.1.35', '2026122701', performanceContracts.current, performanceContracts.current],
    [predecessor034, '0.1.36', '2026122801', performanceContracts.current, performanceContracts.current],
    [predecessor036, '0.1.37', '2026123001', performanceContracts.current, performanceContracts.current],
  ]) {
    const f = fixture({}, { selectedPredecessor, version, buildNumber });
    await runWindowsFinalUpgradeContinuity(f.input, f.deps);
    assert.deepEqual(f.contracts, [predecessorContract, successorContract, successorContract]);
    assert.ok(f.calls.indexOf('launch:seed') < f.calls.indexOf('replace'));
    assert.ok(f.calls.indexOf('replace') < f.calls.indexOf('launch:retained'));
  }
});

test('missing, unadmitted or mismatched release identity cannot select a historical timing contract', async () => {
  for (const mutate of [
    input => { delete input.predecessorIntake; },
    input => { input.predecessorIntake = { ...predecessor, version: '0.1.25' }; },
    input => { input.predecessorIntake = { ...predecessor, extra: true }; },
    input => { input.predecessorIntake = currentPredecessor; },
    input => { input.previous = null; },
    input => { input.previous.version = '0.1.28'; },
    input => { input.previous.sourceRevision = '9'.repeat(40); },
    input => { input.previous.installerSha256 = '9'.repeat(64); },
    input => { input.candidate.version = '0.1.29'; input.candidate.buildNumber = '2026102601'; },
    input => { input.candidate.version = '0.1.30'; },
    input => { input.candidate.buildNumber = '2026102601'; },
  ]) {
    const f = fixture(); mutate(f.input);
    await assert.rejects(runWindowsFinalUpgradeContinuity(f.input, f.deps),
      /ELECTRON_WINDOWS_FINAL_UPGRADE_(?:PREDECESSOR_INTAKE_INVALID|SUCCESSOR_INTAKE_INVALID|PAIR_INVALID)/u);
    assert.deepEqual(f.calls, [], 'refuse before verifying, launching or replacing any package');
  }
});

test('live predecessor descendants refuse replacement before the installer runs', async () => {
  const f = fixture({ processAbsence: async () => { throw new Error('still alive'); } });
  await assert.rejects(runWindowsFinalUpgradeContinuity(f.input, f.deps), /still alive/u);
  assert.ok(!f.calls.includes('replace'));
});

test('lost settings, opt-out, history, projects, process proof or clean quit refuse replacement', async () => {
  for (const key of Object.keys(expectedJourney).filter(key => key !== 'localRefreshTerminal')) {
    const f = fixture(); const launch = f.deps.launchJourney;
    f.deps.launchJourney = async options => ({ ...await launch(options), [key]: false });
    await assert.rejects(runWindowsFinalUpgradeContinuity(f.input, f.deps), /NORMAL_JOURNEY_UNPROVEN/u);
    assert.ok(!f.calls.includes('replace'), key);
  }
  const f = fixture(); const launch = f.deps.launchJourney;
  f.deps.launchJourney = async options => { const result = await launch(options); f.candidateState.tracked = null; return result; };
  await assert.rejects(runWindowsFinalUpgradeContinuity(f.input, f.deps), /NORMAL_JOURNEY_UNPROVEN/u);
  assert.ok(!f.calls.includes('replace'));
});

test('installer mutation of retained profile refuses new application launch', async () => {
  const f = fixture(); let snapshots = 0;
  f.deps.snapshotProfile = async () => ({ sha256: (++snapshots).toString().repeat(64), entries: 9, bytes: 4000 });
  await assert.rejects(runWindowsFinalUpgradeContinuity(f.input, f.deps), /PROFILE_CHANGED_BY_INSTALLER/u);
  assert.ok(f.calls.includes('replace'));
  assert.ok(!f.calls.includes('launch:retained'));
});

test('installer failure never advances to successor runtime', async () => {
  const f = fixture(); f.input.replaceInstaller = async () => { throw new Error('installer unsettled'); };
  await assert.rejects(runWindowsFinalUpgradeContinuity(f.input, f.deps), /installer unsettled/u);
  assert.ok(!f.calls.includes('launch:retained'));
});

test('successor identity, semantic loss and changed runtime bytes fail closed', async () => {
  for (const mode of ['same-asar', 'wrong-source', 'lost-optout', 'lost-history', 'changed-native']) {
    const f = fixture(); const verify = f.deps.verifyPackage, launch = f.deps.launchJourney;
    let newChecks = 0;
    f.deps.verifyPackage = async options => {
      const value = await verify(options);
      if (options.sourceRevision !== newRevision) return value;
      newChecks += 1;
      if (mode === 'same-asar') return { ...value, artifactSha256: oldIdentity.artifactSha256 };
      if (mode === 'wrong-source') return { ...value, sourceRevision: oldRevision };
      if (mode === 'changed-native' && newChecks > 1) return { ...value, native: { ...value.native, keytarSha256: '2'.repeat(64) } };
      return value;
    };
    f.deps.launchJourney = async options => {
      const value = await launch(options);
      return options.changeSettings ? value : { ...value,
        ...(mode === 'lost-optout' ? { sharingOptOutRetained: false } : {}),
        ...(mode === 'lost-history' ? { syntheticIngestionVerified: false } : {}) };
    };
    await assert.rejects(runWindowsFinalUpgradeContinuity(f.input, f.deps), /ELECTRON_WINDOWS_FINAL_UPGRADE_/u, mode);
  }
});

test('profile snapshot binds files/directories and rejects links without retaining names', async t => {
  const root = await mkdtemp(join(tmpdir(), 'windows-upgrade-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'settings')); await writeFile(join(root, 'settings', 'synthetic.json'), '{}');
  const virtual = String.raw`C:\owned\profile`;
  const mapped = target => join(root, ...win32.relative(virtual, target).split('\\').filter(Boolean));
  const deps = { inspect: (path, options) => lstat(mapped(path), options),
    entries: (path, options) => import('node:fs/promises').then(fs => fs.readdir(mapped(path), options)),
    digestFile: async path => sha(await readFile(mapped(path))) };
  const first = await snapshotWindowsFinalUpgradeProfile(virtual, deps);
  assert.equal(first.entries, 2); assert.equal(first.bytes, 2);
  assert.doesNotMatch(JSON.stringify(first), /settings|synthetic/u);
  assert.deepEqual(await snapshotWindowsFinalUpgradeProfile(virtual, deps), first);
  await writeFile(join(root, 'settings', 'synthetic.json'), '{"changed":true}');
  assert.notEqual((await snapshotWindowsFinalUpgradeProfile(virtual, deps)).sha256, first.sha256);
  await symlink(join(root, 'settings'), join(root, 'alias'));
  await assert.rejects(snapshotWindowsFinalUpgradeProfile(virtual, deps), /PROFILE_UNSAFE/u);
});

test('native upgrade refuses non-disposable hosts before touching paths or launching', async () => {
  for (const host of [{ platform: 'darwin', architecture: 'arm64', environment: {} },
    { platform: 'win32', architecture: 'x64', environment: { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' } }]) {
    await assert.rejects(runWindowsFinalUpgrade({}, { ...host,
      runProgram: () => assert.fail('must not launch') }), /DISPOSABLE_WINDOWS_REQUIRED/u);
  }
});

test('failed package continuity cannot acquire positive signed-closure receipt claims', async () => {
  const source = await readFile(new URL('../scripts/smoke-electron-windows-final-upgrade.mjs', import.meta.url), 'utf8');
  const run = source.slice(source.indexOf('export async function runWindowsFinalUpgrade(options'));
  const continuity = run.indexOf('receipt.continuity = await runWindowsFinalUpgradeContinuity(');
  assert.ok(continuity > 0);
  for (const field of ['predecessorSignedClosureVerified', 'successorSignedClosureVerified']) {
    assert.match(run.slice(0, continuity), new RegExp(`${field}: false`, 'u'));
    assert.doesNotMatch(run.slice(0, continuity), new RegExp(`receipt\\.${field} = true`, 'u'));
    assert.ok(run.indexOf(`receipt.${field} = true`) > run.indexOf('    // Positive closure claims', continuity));
  }
});

test('frozen workflow preserves clean intake and adds explicit pinned immutable upgrade preparation', async () => {
  const workflow = await readFile(new URL('../.github/workflows/electron-windows-installer-diagnostic.yml', import.meta.url), 'utf8');
  const wrapper = await readFile(new URL('../scripts/qualify-electron-windows-frozen-installer.mjs', import.meta.url), 'utf8');
  assert.match(workflow, /qualify_upgrade:\n[\s\S]*?required: false\n[\s\S]*?default: false/u);
  assert.match(workflow, /predecessor_intake:\n[\s\S]*?required: false\n[\s\S]*?default: ''/u);
  assert.match(workflow, /QUALIFY_INSTALLED: \$\{\{ inputs\.qualify_installed \}\}/u);
  assert.match(workflow, /QUALIFY_UPGRADE: \$\{\{ inputs\.qualify_upgrade \}\}/u);
  assert.match(workflow, /PREDECESSOR_INTAKE: \$\{\{ inputs\.predecessor_intake \}\}/u);
  assert.match(workflow, /permissions:\n  contents: read\n  actions: read/u);
  assert.match(workflow, /run\.head_sha -cne \$env:SOURCE_REVISION/u);
  assert.match(workflow, /artifact\.workflow_run\.id -ne \[long\]\$env:SIGNING_RUN_ID/u);
  assert.doesNotMatch(workflow, /secrets\.|id-token: write|contents: write/u);
  assert.match(wrapper, /if \(predecessorIntake === null\) \{[\s\S]*?await runWindowsSignedInstalled\(/u);
  assert.match(wrapper, /validateWindowsFinalUpgradePair\(predecessorIntake, candidate\)/u);
  assert.match(wrapper, /const predecessorFile = windowsFinalUpgradePredecessorFile\(predecessorIntake\)/u);
  assert.match(wrapper, /program\('gh', \['release', 'verify', predecessorTag, '--repo', 'adamallcock\/tibotattle'\]/u);
  const admission = wrapper.indexOf('validateWindowsFinalUpgradePredecessorManifest(await');
  const installerDownload = wrapper.indexOf("'--pattern', predecessorFile");
  const signature = wrapper.indexOf('await verifyWindowsSignedInstalledSignature(installer');
  const extraction = wrapper.indexOf("program(sevenZip, ['x'");
  assert.ok(admission >= 0 && admission < installerDownload);
  assert.ok(signature >= 0 && signature < extraction);
  assert.match(wrapper, /expectedVersion: predecessorIntake\.version/u);
  assert.match(wrapper, /referenceOrigin: 'extracted_from_exact_signed_installer'/u);
  assert.match(wrapper, /independentPreSigningStage: false/u);
  assert.match(workflow, /path: \|\n            \.release-build\/electron-production\/win32-x64\/evidence\//u);
  for (const role of ['candidate', 'predecessor']) {
    const retained = wrapper.indexOf(`const ${role}Comparison = await retainWindowsFrozenComparison({ sourceCandidatePath: ${role}.sourceCandidatePath,`);
    assert.ok(retained >= 0 && retained < wrapper.indexOf('const receipt = await runWindowsFinalUpgrade('));
    assert.match(wrapper, new RegExp(`assert\\.equal\\(receipt\\.${role === 'candidate' ? 'sourceCandidateSha256' : 'predecessorSourceCandidateSha256'}, ${role}Comparison\\.sha256\\)`, 'u'));
  }
  assert.doesNotMatch(wrapper, /--clobber|--publish|--sign\b|release.*create/u);
});


test('installed predecessor and successor ASAR/executable must match the exact extracted signed payload', async () => {
  for (const source of [oldRevision, newRevision]) {
    for (const key of ['artifactSha256', 'executableSha256']) {
      const f = fixture(); const verify = f.deps.verifyPackage;
      f.deps.verifyPackage = async options => ({ ...await verify(options),
        ...(options.sourceRevision === source ? { [key]: '9'.repeat(64) } : {}) });
      await assert.rejects(runWindowsFinalUpgradeContinuity(f.input, f.deps), /PACKAGE_IDENTITY_INVALID/u);
      assert.ok(!f.calls.includes(source === oldRevision ? 'launch:seed' : 'launch:retained'));
    }
  }
});
