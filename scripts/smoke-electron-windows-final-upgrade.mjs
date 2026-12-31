// Exact signed predecessor -> exact signed successor NSIS replacement. Uses one
// owned profile and the normal UI journey; it does not exercise electron-updater.
import { createHash } from 'node:crypto';
import { lstat, mkdtemp, open, readdir, rm, rmdir } from 'node:fs/promises';
import { win32 } from 'node:path';
import {
  assertWindowsSignedInstalledPath as safePath,
  readWindowsSignedInstalledEvidence as boundedEvidence,
  digestWindowsSignedInstalledFile as digest,
  verifyWindowsSignedInstalledSignature as signature,
  inspectWindowsSignedInstalledRegistry as registry,
  cleanWindowsSignedInstalledUninstallerResidue as cleanUninstallerResidue,
  parseWindowsSignedInstalledArguments, signedInstalledCleanupEligible,
} from './smoke-electron-windows-signed-installed.mjs';
import {
  assertCandidateProcessAbsence, installOutboundFirewallBlock, removeOutboundFirewallBlock,
  launchAndRenderCandidate, prepareWindowsNormalCandidateProfile,
  seedWindowsNormalCandidateCodexFixture, verifyWindowsNormalCandidateOptOut,
  verifyWindowsNormalCandidateSmokePackage, WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS,
} from './smoke-electron-windows-normal-candidate.mjs';
import {
  prepareWindowsDevelopmentProfile, WINDOWS_ELECTRON_BINDING_RELATIVE_PATH,
  WINDOWS_ELECTRON_KEYTAR_RELATIVE_PATH,
} from './launch-electron-windows-development.mjs';
import {
  assertPinnedNsisSilentInstallDoesNotAutoRun, buildWindowsNsisInstallArguments,
  buildWindowsNsisUninstallArguments, runWindowsNsisLifecycleProgram,
} from './smoke-electron-windows-nsis-lifecycle.mjs';

const PREFIX = 'ELECTRON_WINDOWS_FINAL_UPGRADE_';
const SHA256 = /^[0-9a-f]{64}$/u;
const APP = 'TiboTattle.exe';
const UNINSTALLER = 'Uninstall TiboTattle.exe';
const fail = code => { throw Object.assign(new Error(`${PREFIX}${code}`), { code: `${PREFIX}${code}` }); };
const fixedCode = error => /^ELECTRON_WINDOWS_[A-Z_]+$/u.test(error?.code ?? '') ? error.code : `${PREFIX}FAILED`;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const successful = result => result?.settled === true && result.timedOut === false && result.exitCode === 0;
export const WINDOWS_FINAL_UPGRADE_PREDECESSOR = Object.freeze({
  schemaVersion: 'tibotattle-windows-final-upgrade-predecessor-v1',
  version: '0.1.26',
  target: 'win32-x64',
  sourceRevision: 'acfc385c95b49b8e1040cedfa857659b49a61d8d',
  manifestSha256: 'be65a83f8c1f060b7c5cf6141b6332c02df730dc1a2aac696442e4e433c123cc',
  installerSha256: 'c8d4bb4f533cd3688a738d6b2851bb9292642e8889ac944eb37dcea3b7026957',
  installerBytes: 101301024,
});
export const WINDOWS_FINAL_UPGRADE_PREDECESSOR_FILE = 'TiboTattle-0.1.26-Windows-x64.exe';
// Exact immutable v0.1.28 release-manifest.json and downloaded installer bytes.
export const WINDOWS_FINAL_UPGRADE_PREDECESSOR_V2 = Object.freeze({
  schemaVersion: 'tibotattle-windows-final-upgrade-predecessor-v2',
  version: '0.1.28',
  target: 'win32-x64',
  sourceRevision: 'bf84bc6c04372bb2cee64ef4a4f29981432fc3eb',
  manifestSha256: '459b89538461b4249dc38e9bbcb5f7c6eb8f49b202856f3cc4f1db8a57650f89',
  installerSha256: '4f536f2da0dba7a9e2f04adf959d0069256c9d16da7d8d61d31585b7d6f9c36e',
  installerBytes: 105541856,
});
// Digest and size match GitHub's immutable release metadata and manifest.
export const WINDOWS_FINAL_UPGRADE_PREDECESSOR_V3 = Object.freeze({
  schemaVersion: 'tibotattle-windows-final-upgrade-predecessor-v3',
  version: '0.1.29',
  target: 'win32-x64',
  sourceRevision: '905d9f9682ef472671eb87281fb35ead38711561',
  manifestSha256: '731b1ffe5d1c5fa9a8e38c23c439d2f77327fa045b25cf31da955a6834da446c',
  installerSha256: 'd8b38010237f0a603c7d3980e8435f16b0c0ab84c71b73371eaf56f393417cb7',
  installerBytes: 105911200,
});
export const WINDOWS_FINAL_UPGRADE_PREDECESSOR_V4 = Object.freeze({
  schemaVersion: 'tibotattle-windows-final-upgrade-predecessor-v4',
  version: '0.1.30',
  target: 'win32-x64',
  sourceRevision: '0bb1fa31932a56adeb54d8abbb17118d2e1d434f',
  manifestSha256: '55e976ef04b8193530d6a33580b16ae0cf1f35ac12bb643054dfbbe9965d6cfe',
  installerSha256: 'c25e5796167ca752ed1ac1efdab0984022302c7539ae8fee61cfe616d4fa6ffa',
  installerBytes: 105919896,
});
export const WINDOWS_FINAL_UPGRADE_PREDECESSOR_V5 = Object.freeze({
  schemaVersion: 'tibotattle-windows-final-upgrade-predecessor-v5',
  version: '0.1.31',
  target: 'win32-x64',
  sourceRevision: 'a8a650092ca371db9df54279b86c34b947636909',
  manifestSha256: 'b3cbec0c09dcb1920022f801dfb27d5d0b24f163489666433f844a983a6ee402',
  installerSha256: '3338fbc7a3f8e64430f7e61612fa3138cd096196a75bf18bd31f7fd988d297f0',
  installerBytes: 105908872,
});
export const WINDOWS_FINAL_UPGRADE_PREDECESSOR_V6 = Object.freeze({
  schemaVersion: 'tibotattle-windows-final-upgrade-predecessor-v6',
  version: '0.1.32',
  target: 'win32-x64',
  sourceRevision: 'fc25629cf72ad9a2cd2f0a87f31c94a8befff2f5',
  manifestSha256: '7253c882b48cb35d9ddf840dfd9800f09adeaf930332b998f53681ff2683efb1',
  installerSha256: '001087f8f0a1681866933f57b723d12da2a43a8038009d4b441cb78c2d03faa5',
  installerBytes: 105935992,
});
export const WINDOWS_FINAL_UPGRADE_PREDECESSOR_V7 = Object.freeze({
  schemaVersion: 'tibotattle-windows-final-upgrade-predecessor-v7',
  version: '0.1.33',
  target: 'win32-x64',
  sourceRevision: 'cf09da61432c54edae1a1a18afbc8e30f37d1d4c',
  manifestSha256: 'cf52ccefbc10945cd31aa4d328cbbca361c4ec30107aa46f30e4c87523dff7a2',
  installerSha256: 'ba97aaa9c6d070eb04aaee8265fbb34ee10d305c9e4725e443926b5c0153bfe4',
  installerBytes: 105915352,
});
export const WINDOWS_FINAL_UPGRADE_PREDECESSOR_V8 = Object.freeze({
  schemaVersion: 'tibotattle-windows-final-upgrade-predecessor-v8',
  version: '0.1.34',
  target: 'win32-x64',
  sourceRevision: '9ca2c1f9dece0bdf1331142ea352fb2ea57d6986',
  manifestSha256: '2b68322b113719c8a1cd36d7a9f53c0cceecc36990939a75fd04220d8380b96b',
  installerSha256: '8d889f4a9fae17a037276dfa876a0a5d3b3b67f90efb775051910a1752b5f369',
  installerBytes: 105986808,
});
// Exact public v0.1.36 manifest and signed installer identities.
export const WINDOWS_FINAL_UPGRADE_PREDECESSOR_V9 = Object.freeze({
  schemaVersion: 'tibotattle-windows-final-upgrade-predecessor-v9',
  version: '0.1.36',
  target: 'win32-x64',
  sourceRevision: '35de035ecf32eb98ed72db00599efc9c599d5e16',
  manifestSha256: '653ddd3716923fdbbbafd7aa4cfb3f4fec09aaa7f08cfb7c898256a5a13458cd',
  installerSha256: '1548364ab8c39f1a00dafca45f00b4a6b1c38693570f3754417b7ee5c2ce110f',
  installerBytes: 106003400,
});
const PREDECESSORS = Object.freeze({
  [WINDOWS_FINAL_UPGRADE_PREDECESSOR.schemaVersion]: WINDOWS_FINAL_UPGRADE_PREDECESSOR,
  [WINDOWS_FINAL_UPGRADE_PREDECESSOR_V2.schemaVersion]: WINDOWS_FINAL_UPGRADE_PREDECESSOR_V2,
  [WINDOWS_FINAL_UPGRADE_PREDECESSOR_V3.schemaVersion]: WINDOWS_FINAL_UPGRADE_PREDECESSOR_V3,
  [WINDOWS_FINAL_UPGRADE_PREDECESSOR_V4.schemaVersion]: WINDOWS_FINAL_UPGRADE_PREDECESSOR_V4,
  [WINDOWS_FINAL_UPGRADE_PREDECESSOR_V5.schemaVersion]: WINDOWS_FINAL_UPGRADE_PREDECESSOR_V5,
  [WINDOWS_FINAL_UPGRADE_PREDECESSOR_V6.schemaVersion]: WINDOWS_FINAL_UPGRADE_PREDECESSOR_V6,
  [WINDOWS_FINAL_UPGRADE_PREDECESSOR_V7.schemaVersion]: WINDOWS_FINAL_UPGRADE_PREDECESSOR_V7,
  [WINDOWS_FINAL_UPGRADE_PREDECESSOR_V8.schemaVersion]: WINDOWS_FINAL_UPGRADE_PREDECESSOR_V8,
  [WINDOWS_FINAL_UPGRADE_PREDECESSOR_V9.schemaVersion]: WINDOWS_FINAL_UPGRADE_PREDECESSOR_V9,
});
const PREDECESSOR_MANIFEST_BYTES = Object.freeze({
  '0.1.26': 5866,
  '0.1.28': 5429,
  '0.1.29': 5819,
  '0.1.30': 5819,
  '0.1.31': 5819,
  '0.1.32': 5819,
  '0.1.33': 5819,
  '0.1.34': 5819,
  '0.1.36': 5819,
});
const SUCCESSOR_PREDECESSORS = Object.freeze({
  '0.1.27': WINDOWS_FINAL_UPGRADE_PREDECESSOR,
  '0.1.28': WINDOWS_FINAL_UPGRADE_PREDECESSOR,
  '0.1.29': WINDOWS_FINAL_UPGRADE_PREDECESSOR_V2,
  '0.1.30': WINDOWS_FINAL_UPGRADE_PREDECESSOR_V3,
  '0.1.31': WINDOWS_FINAL_UPGRADE_PREDECESSOR_V4,
  '0.1.32': WINDOWS_FINAL_UPGRADE_PREDECESSOR_V5,
  '0.1.33': WINDOWS_FINAL_UPGRADE_PREDECESSOR_V6,
  '0.1.34': WINDOWS_FINAL_UPGRADE_PREDECESSOR_V7,
  '0.1.35': WINDOWS_FINAL_UPGRADE_PREDECESSOR_V8,
  '0.1.36': WINDOWS_FINAL_UPGRADE_PREDECESSOR_V8,
  '0.1.37': WINDOWS_FINAL_UPGRADE_PREDECESSOR_V9,
});
const FINAL_SUCCESSORS = Object.freeze({
  '0.1.27': Object.freeze({ version: '0.1.27', buildNumber: '2026100301',
    receiptSchema: 'tibotattle-windows-final-upgrade-v1' }),
  '0.1.28': Object.freeze({ version: '0.1.28', buildNumber: '2026100901',
    receiptSchema: 'tibotattle-windows-final-upgrade-v2' }),
  '0.1.29': Object.freeze({ version: '0.1.29', buildNumber: '2026102601',
    receiptSchema: 'tibotattle-windows-final-upgrade-v3' }),
  '0.1.30': Object.freeze({ version: '0.1.30', buildNumber: '2026112101',
    receiptSchema: 'tibotattle-windows-final-upgrade-v4' }),
  '0.1.31': Object.freeze({ version: '0.1.31', buildNumber: '2026112701',
    receiptSchema: 'tibotattle-windows-final-upgrade-v5' }),
  '0.1.32': Object.freeze({ version: '0.1.32', buildNumber: '2026121101',
    receiptSchema: 'tibotattle-windows-final-upgrade-v6' }),
  '0.1.33': Object.freeze({ version: '0.1.33', buildNumber: '2026122001',
    receiptSchema: 'tibotattle-windows-final-upgrade-v7' }),
  '0.1.34': Object.freeze({ version: '0.1.34', buildNumber: '2026122101',
    receiptSchema: 'tibotattle-windows-final-upgrade-v8' }),
  '0.1.35': Object.freeze({ version: '0.1.35', buildNumber: '2026122701',
    receiptSchema: 'tibotattle-windows-final-upgrade-v9' }),
  '0.1.36': Object.freeze({ version: '0.1.36', buildNumber: '2026122801',
    receiptSchema: 'tibotattle-windows-final-upgrade-v10' }),
  '0.1.37': Object.freeze({ version: '0.1.37', buildNumber: '2026123001',
    receiptSchema: 'tibotattle-windows-final-upgrade-v11' }),
});
// Select the response grammar from authenticated release identity, never from
// whatever the running application happens to return. New releases need review.
const PERFORMANCE_CONTRACTS = Object.freeze({
  '0.1.26': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.historical,
  '0.1.27': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.historical,
  '0.1.28': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.historical,
  '0.1.29': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.current,
  '0.1.30': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.current,
  '0.1.31': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.current,
  '0.1.32': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.current,
  '0.1.33': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.current,
  '0.1.34': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.current,
  '0.1.35': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.current,
  '0.1.36': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.current,
  '0.1.37': WINDOWS_NORMAL_CANDIDATE_PERFORMANCE_CONTRACTS.current,
});
export function resolveWindowsFinalUpgradeSuccessor({ version, buildNumber } = {}) {
  const successor = typeof version === 'string' && Object.hasOwn(FINAL_SUCCESSORS, version)
    ? FINAL_SUCCESSORS[version] : null;
  if (!successor || buildNumber !== successor.buildNumber) fail('SUCCESSOR_INTAKE_INVALID');
  return successor;
}

/** Caller-supplied URLs, alternative releases, extra fields and inferred versions
 * are not intake. A new predecessor needs its own reviewed public evidence. */
export function validateWindowsFinalUpgradePredecessor(value) {
  const predecessor = typeof value?.schemaVersion === 'string' && Object.hasOwn(PREDECESSORS, value.schemaVersion)
    ? PREDECESSORS[value.schemaVersion] : null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !predecessor || Object.keys(value).length !== Object.keys(predecessor).length
      || Object.entries(predecessor).some(([key, expected]) => value[key] !== expected)) {
    fail('PREDECESSOR_INTAKE_INVALID');
  }
  return predecessor;
}
export function windowsFinalUpgradePredecessorFile(value) {
  return `TiboTattle-${validateWindowsFinalUpgradePredecessor(value).version}-Windows-x64.exe`;
}
export function validateWindowsFinalUpgradePair(intake, candidate) {
  const predecessor = validateWindowsFinalUpgradePredecessor(intake);
  const successor = resolveWindowsFinalUpgradeSuccessor(candidate);
  if (predecessor !== SUCCESSOR_PREDECESSORS[successor.version]) fail('PAIR_INVALID');
  return successor;
}
export function parseWindowsFinalUpgradeMode({ qualifyInstalled, qualifyUpgrade, predecessorIntake } = {}) {
  if (!['true', 'false', ''].includes(qualifyUpgrade ?? '')
      || !['true', 'false', ''].includes(qualifyInstalled ?? '')) fail('MODE_INVALID');
  if (qualifyUpgrade !== 'true') {
    if (predecessorIntake !== undefined && predecessorIntake !== '') fail('MODE_INVALID');
    return null;
  }
  if (qualifyInstalled !== 'true' || typeof predecessorIntake !== 'string'
      || Buffer.byteLength(predecessorIntake) > 4096) fail('MODE_INVALID');
  let value;
  try { value = JSON.parse(predecessorIntake); } catch { fail('PREDECESSOR_INTAKE_INVALID'); }
  return validateWindowsFinalUpgradePredecessor(value);
}
export function validateWindowsFinalUpgradePredecessorManifest(bytes, intake) {
  validateWindowsFinalUpgradePredecessor(intake);
  const file = windowsFinalUpgradePredecessorFile(intake);
  const tag = `v${intake.version}`;
  const manifestBytes = PREDECESSOR_MANIFEST_BYTES[intake.version];
  if (!Buffer.isBuffer(bytes) || bytes.length !== manifestBytes || hash(bytes) !== intake.manifestSha256) {
    fail('PREDECESSOR_MANIFEST_INVALID');
  }
  let manifest;
  try { manifest = JSON.parse(bytes.toString('utf8')); } catch { fail('PREDECESSOR_MANIFEST_INVALID'); }
  const rows = manifest.artifacts?.filter(row => row.platform === 'windows' && row.architecture === 'x64');
  const row = rows?.[0];
  if (manifest.schemaVersion !== 'usage-monitor-release-evidence-v1' || manifest.version !== intake.version
      || manifest.tag !== tag || manifest.commit !== intake.sourceRevision
      || manifest.repository !== 'https://github.com/adamallcock/tibotattle'
      || rows?.length !== 1 || row.version !== intake.version || row.sha256 !== intake.installerSha256
      || row.bytes !== intake.installerBytes || row.fileName !== file
      || row.downloadUrl !== `https://github.com/adamallcock/tibotattle/releases/download/${tag}/${file}`
      || row.format !== 'exe' || row.distribution !== 'github-release' || row.channel !== 'direct'
      || row.source?.commit !== intake.sourceRevision || row.source?.tag !== tag
      || row.source?.version !== intake.version || row.nativeTrust?.publisher !== 'Adam Allcock'
      || row.assurances?.authenticodeSigned !== true || row.assurances?.timestamped !== true) {
    fail('PREDECESSOR_MANIFEST_INVALID');
  }
  return intake;
}

function normalOptions(options, appPath) {
  return { appPath, stagedAppPath: options.stagedAppPath,
    sourceCandidatePath: options.sourceCandidatePath, sourceRevision: options.sourceRevision };
}
function validateIdentity(identity, selected) {
  if (identity?.sourceRevision !== selected.sourceRevision || identity.target !== 'win32-x64'
      || !SHA256.test(identity.artifactSha256 ?? '') || !SHA256.test(identity.executableSha256 ?? '')
      || identity.artifactSha256 !== selected.expectedAsarSha256
      || identity.executableSha256 !== selected.expectedExecutableSha256
      || !SHA256.test(identity.native?.windowsFilesystemSha256 ?? '')
      || !SHA256.test(identity.native?.keytarSha256 ?? '')) fail('PACKAGE_IDENTITY_INVALID');
  return identity;
}
function validateJourney(journey, candidateState) {
  if (candidateState.quiescent !== true || !Array.isArray(candidateState.tracked)
      || candidateState.tracked.length < 2
      || ['dashboardRendered', 'localRefreshObserved', 'syntheticIngestionVerified',
        'projectsAndThreadsVerified', 'sharingOptOutRetained', 'settingsPersisted', 'cleanQuit']
        .some(key => journey?.[key] !== true)
      || !['succeeded', 'degraded'].includes(journey.localRefreshTerminal)) fail('NORMAL_JOURNEY_UNPROVEN');
}

/** Names and hashes remain private in memory. Only equality/counts enter the
 * receipt. With no app processes alive, NSIS must not change this owned profile. */
export async function snapshotWindowsFinalUpgradeProfile(root, {
  inspect = lstat, entries = readdir, digestFile = digest,
} = {}) {
  const rows = []; let total = 0;
  async function visit(directory, relative = '') {
    const info = await inspect(directory, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) fail('PROFILE_UNSAFE');
    const children = await entries(directory, { withFileTypes: true });
    for (const item of children.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!item.name || /[\\/\0]/u.test(item.name) || ['.', '..'].includes(item.name)) fail('PROFILE_UNSAFE');
      const name = relative ? `${relative}/${item.name}` : item.name;
      const target = win32.join(directory, item.name);
      const metadata = await inspect(target, { bigint: true });
      if (metadata.isSymbolicLink()) fail('PROFILE_UNSAFE');
      if (metadata.isDirectory()) {
        rows.push([name, 'directory']);
        if (rows.length > 8192) fail('PROFILE_LIMIT');
        await visit(target, name);
      } else {
        if (!metadata.isFile() || metadata.nlink !== 1n || metadata.size > 64n * 1024n * 1024n) fail('PROFILE_UNSAFE');
        total += Number(metadata.size);
        if (total > 256 * 1024 * 1024 || rows.length >= 8192) fail('PROFILE_LIMIT');
        rows.push([name, Number(metadata.size), await digestFile(target)]);
      }
    }
    const after = await inspect(directory, { bigint: true });
    if (!after.isDirectory() || after.isSymbolicLink() || ['dev', 'ino', 'mtimeNs', 'ctimeNs'].some(key => after[key] !== info[key])) fail('PROFILE_CHANGED');
  }
  await visit(root);
  if (!rows.length) fail('PROFILE_EMPTY');
  return Object.freeze({ sha256: hash(JSON.stringify(rows)), entries: rows.length, bytes: total });
}

/** The synthetic injection boundary tests ordering/refusal; native callers use
 * these defaults. Replacing files precedes successor runtime, with no reseeding. */
export async function runWindowsFinalUpgradeContinuity({ previous, candidate, predecessorIntake, appPath,
  profile, seed, environment, candidateState, replaceInstaller }, {
  verifyPackage = verifyWindowsNormalCandidateSmokePackage,
  launchJourney = launchAndRenderCandidate, verifyOptOut = verifyWindowsNormalCandidateOptOut,
  processAbsence = assertCandidateProcessAbsence, snapshotProfile = snapshotWindowsFinalUpgradeProfile,
} = {}) {
  const intake = validateWindowsFinalUpgradePredecessor(predecessorIntake);
  const successor = validateWindowsFinalUpgradePair(intake, candidate);
  if (previous?.version !== intake.version || previous.sourceRevision !== intake.sourceRevision
      || previous.installerSha256 !== intake.installerSha256
      || !Object.hasOwn(PERFORMANCE_CONTRACTS, intake.version)
      || !Object.hasOwn(PERFORMANCE_CONTRACTS, successor.version)) fail('PAIR_INVALID');
  const oldOptions = normalOptions(previous, appPath), newOptions = normalOptions(candidate, appPath);
  const oldIdentity = validateIdentity(await verifyPackage(oldOptions), previous);
  const first = await launchJourney({ appPath, profile, environment, changeSettings: true, candidateState,
    performanceContract: PERFORMANCE_CONTRACTS[intake.version] });
  validateJourney(first, candidateState);
  // The launch helper retains PID + creation identity for the main process and
  // every observed companion/renderer descendant, including reparented ones.
  await processAbsence({ appPath, environment, tracked: candidateState.tracked });
  if (await verifyOptOut(seed) !== true) fail('OPT_OUT_UNPROVEN');
  if (JSON.stringify(await verifyPackage(oldOptions)) !== JSON.stringify(oldIdentity)) fail('PREDECESSOR_BYTES_CHANGED');
  const profileBefore = await snapshotProfile(profile.root);
  await replaceInstaller();
  const profileAfter = await snapshotProfile(profile.root);
  if (JSON.stringify(profileBefore) !== JSON.stringify(profileAfter)) fail('PROFILE_CHANGED_BY_INSTALLER');
  const newIdentity = validateIdentity(await verifyPackage(newOptions), candidate);
  if (oldIdentity.artifactSha256 === newIdentity.artifactSha256) fail('SUCCESSOR_BYTES_UNCHANGED');
  // Runtime may migrate schemas/caches. Its observed totals/settings/opt-out,
  // rather than byte equality after launch, establish semantic continuity.
  for (let index = 0; index < 2; index += 1) {
    const journey = await launchJourney({ appPath, profile, environment, changeSettings: false, candidateState,
      performanceContract: PERFORMANCE_CONTRACTS[successor.version] });
    validateJourney(journey, candidateState);
    await processAbsence({ appPath, environment, tracked: candidateState.tracked });
    if (await verifyOptOut(seed) !== true) fail('OPT_OUT_UNPROVEN');
    if (JSON.stringify(await verifyPackage(newOptions)) !== JSON.stringify(newIdentity)) fail('SUCCESSOR_BYTES_CHANGED');
  }
  return Object.freeze({ predecessorIdentity: oldIdentity, successorIdentity: newIdentity,
    predecessorNormalJourney: true, predecessorOwnedProcessesExited: true,
    profileUnchangedAcrossInstaller: true, preservedProfileEntries: profileBefore.entries,
    syntheticHistoryRetainedAcrossUpgrade: true, projectsAndThreadsRetainedAcrossUpgrade: true,
    settingsRetainedAcrossUpgrade: true, durableOptOutRetainedAcrossUpgrade: true,
    successorNormalJourney: true, successorColdRestart: true, successorOwnedProcessesExited: true });
}

function validateOptions(options) {
  for (const selected of [options?.candidate, options?.predecessor]) {
    parseWindowsSignedInstalledArguments(['--execute', '--installer', selected?.installerPath,
      '--installer-sha256', selected?.installerSha256, '--staged-app', selected?.stagedAppPath,
      '--source-candidate', selected?.sourceCandidatePath, '--source-revision', selected?.sourceRevision,
      '--receipt', options?.receiptPath]);
    if (!SHA256.test(selected.expectedAsarSha256 ?? '')
        || !SHA256.test(selected.expectedExecutableSha256 ?? '')) fail('PACKAGE_IDENTITY_INVALID');
  }
  const intake = validateWindowsFinalUpgradePredecessor(options?.predecessorIntake);
  if (options.predecessor.sourceRevision !== intake.sourceRevision
      || options.predecessor.installerSha256 !== intake.installerSha256
      || options.candidate.sourceRevision === intake.sourceRevision
      || options.candidate.installerSha256 === intake.installerSha256
      || options.predecessor.installerPath === options.candidate.installerPath
      || options.predecessor.stagedAppPath === options.candidate.stagedAppPath) fail('PAIR_INVALID');
  return intake;
}
async function safeOwnedRoot(root, identity) {
  await safePath(root, true);
  const current = await lstat(root, { bigint: true });
  if (current.dev !== identity.dev || current.ino !== identity.ino) fail('OWNERSHIP_CHANGED');
}

export async function runWindowsFinalUpgrade(options, {
  platform = process.platform, architecture = process.arch, environment = process.env,
  runProgram = runWindowsNsisLifecycleProgram,
} = {}) {
  if (platform !== 'win32' || architecture !== 'x64' || process.version !== 'v26.2.0'
      || environment.GITHUB_ACTIONS !== 'true' || environment.RUNNER_ENVIRONMENT !== 'github-hosted') {
    fail('DISPOSABLE_WINDOWS_REQUIRED');
  }
  const intake = validateOptions(options);
  const successor = validateWindowsFinalUpgradePair(intake, options.candidate);
  await safePath(environment.RUNNER_TEMP, true);
  await safePath(win32.dirname(options.receiptPath), true);
  validateWindowsFinalUpgradePredecessorManifest(await boundedEvidence(options.predecessorManifestPath, 64 * 1024), intake);
  const receiptHandle = await open(options.receiptPath, 'wx', 0o600);
  const receipt = { schemaVersion: successor.receiptSchema, status: 'failed',
    ...(successor.receiptSchema !== 'tibotattle-windows-final-upgrade-v1' ? { version: successor.version, buildNumber: successor.buildNumber } : {}),
    sourceRevision: options.candidate.sourceRevision, installerSha256: options.candidate.installerSha256,
    predecessor: intake, referenceOrigin: 'extracted_from_exact_signed_installers',
    independentPreSigningStage: false, rebuilt: false, resigned: false, published: false,
    signedPredecessorVerified: false, signedSuccessorVerified: false,
    predecessorSignedClosureVerified: false, successorSignedClosureVerified: false,
    predecessorInstallation: false, installerReplacement: false, continuity: null,
    uninstall: false, outboundFirewallRuleRemoved: false, ownedProfileRemoved: false, cleanup: false,
    automaticUpdaterReplacement: 'not_exercised',
    credentialPersistence: 'not_requalified_by_this_normal_journey',
    hostedEnrollment: 'not_exercised', notificationDelivery: 'requires_user_test', productionReady: false };
  let root = null, rootIdentity = null, installRoot = null, appPath = null, profile = null;
  let profileIdentity = null;
  let firewallName = null, installAttempted = false, installSettled = false, errorCode = null;
  const candidateState = { quiescent: true, tracked: null };
  const sourceBytes = new Map();
  async function install(selected) {
    await safeOwnedRoot(root, rootIdentity);
    await assertCandidateProcessAbsence({ appPath, environment, tracked: candidateState.tracked, runProgram });
    if (await digest(selected.installerPath) !== selected.installerSha256) fail('INSTALLER_CHANGED');
    await signature(selected.installerPath, environment, runProgram);
    installAttempted = true; installSettled = false;
    const result = await runProgram(selected.installerPath, buildWindowsNsisInstallArguments(installRoot),
      { environment, timeoutMs: 300_000 });
    installSettled = result?.settled === true && result.timedOut === false;
    if (!successful(result)) fail('INSTALL_FAILED');
    if (await registry(installRoot, environment, runProgram) !== 'expected-v1') fail('INSTALL_REGISTRY_INVALID');
    for (const target of [appPath, win32.join(installRoot, UNINSTALLER),
      win32.join(installRoot, 'resources', 'app.asar.unpacked', WINDOWS_ELECTRON_BINDING_RELATIVE_PATH),
      win32.join(installRoot, 'resources', 'app.asar.unpacked', WINDOWS_ELECTRON_KEYTAR_RELATIVE_PATH)]) {
      await signature(target, environment, runProgram);
    }
  }
  try {
    for (const [key, selected] of [['predecessor', options.predecessor], ['candidate', options.candidate]]) {
      sourceBytes.set(key, await boundedEvidence(selected.sourceCandidatePath, 128 * 1024));
      const staged = JSON.parse((await boundedEvidence(win32.join(selected.stagedAppPath, 'package.json'), 128 * 1024)).toString('utf8'));
      if (staged.version !== (key === 'predecessor' ? intake.version : successor.version)
          || (key === 'candidate' && staged.tibotattleDistribution?.buildNumber !== successor.buildNumber)
          || staged.tibotattleDistribution?.sourceRevision !== selected.sourceRevision
          || staged.tibotattleDistribution?.target !== 'win32-x64') fail('PAIR_INVALID');
      if (await digest(selected.installerPath) !== selected.installerSha256) fail('INSTALLER_HASH_MISMATCH');
      if (key === 'predecessor' && (await lstat(selected.installerPath)).size !== intake.installerBytes) fail('PREDECESSOR_SIZE_INVALID');
      await signature(selected.installerPath, environment, runProgram);
      receipt[key === 'predecessor' ? 'signedPredecessorVerified' : 'signedSuccessorVerified'] = true;
    }
    receipt.predecessorSourceCandidateSha256 = hash(sourceBytes.get('predecessor'));
    receipt.sourceCandidateSha256 = hash(sourceBytes.get('candidate'));
    if (await assertPinnedNsisSilentInstallDoesNotAutoRun() !== true) fail('NSIS_TEMPLATE_UNVERIFIED');
    root = await mkdtemp(win32.join(environment.RUNNER_TEMP, 'tibotattle-final-upgrade-'));
    await safePath(root, true); rootIdentity = await lstat(root, { bigint: true });
    installRoot = win32.join(root, 'app'); appPath = win32.join(installRoot, APP);
    if (await registry(installRoot, environment, runProgram) !== 'absent-v1') fail('REGISTRY_DIRTY');
    await install(options.predecessor);
    receipt.predecessorInstallation = true;
    profile = await prepareWindowsDevelopmentProfile({ appPath, profilePath: win32.join(root, 'profile') });
    profileIdentity = await lstat(profile.root, { bigint: true });
    await seedWindowsNormalCandidateCodexFixture({ profile });
    const seed = await prepareWindowsNormalCandidateProfile({ profile, stagedAppPath: options.predecessor.stagedAppPath });
    firewallName = await installOutboundFirewallBlock({ appPath, environment });
    receipt.continuity = await runWindowsFinalUpgradeContinuity({ previous: options.predecessor,
      candidate: options.candidate, predecessorIntake: intake, appPath, profile, seed, environment, candidateState,
      replaceInstaller: async () => {
        if (candidateState.quiescent !== true) fail('PREDECESSOR_PROCESS_REMAINS');
        if (await registry(installRoot, environment, runProgram) !== 'expected-v1') fail('UPGRADE_OWNERSHIP_UNPROVEN');
        await install(options.candidate);
        receipt.installerReplacement = true;
      } }, { snapshotProfile: async selected => {
        if (selected !== profile.root) fail('OWNERSHIP_CHANGED');
        await safeOwnedRoot(profile.root, profileIdentity);
        return snapshotWindowsFinalUpgradeProfile(profile.root);
      } });
    // Positive closure claims require the package verifier, not signatures alone.
    receipt.predecessorSignedClosureVerified = true;
    receipt.successorSignedClosureVerified = true;
    for (const [key, selected] of [['predecessor', options.predecessor], ['candidate', options.candidate]]) {
      if (!(await boundedEvidence(selected.sourceCandidatePath, 128 * 1024)).equals(sourceBytes.get(key))) fail('SOURCE_CANDIDATE_CHANGED');
    }
  } catch (error) { errorCode = fixedCode(error); }
  finally {
    if (signedInstalledCleanupEligible({ installAttempted, installSettled, safeToUninstall: candidateState.quiescent })) {
      try {
        await safeOwnedRoot(root, rootIdentity);
        await assertCandidateProcessAbsence({ appPath, environment, tracked: candidateState.tracked, runProgram });
        if (await registry(installRoot, environment, runProgram) !== 'expected-v1') fail('UNINSTALL_OWNERSHIP_UNPROVEN');
        const uninstaller = win32.join(installRoot, UNINSTALLER), uninstallerDigest = await digest(uninstaller);
        await signature(uninstaller, environment, runProgram);
        if (!successful(await runProgram(uninstaller, buildWindowsNsisUninstallArguments(installRoot),
          { environment, timeoutMs: 120_000 }))) fail('UNINSTALL_FAILED');
        if (await registry(installRoot, environment, runProgram) !== 'absent-v1') fail('UNINSTALL_REGISTRY_REMAINS');
        await cleanUninstallerResidue(installRoot, uninstallerDigest);
        receipt.uninstall = true;
      } catch (error) { errorCode ??= fixedCode(error); }
    }
    if (firewallName !== null && candidateState.quiescent === true && installSettled) {
      receipt.outboundFirewallRuleRemoved = await removeOutboundFirewallBlock({ appPath, environment, name: firewallName });
      if (!receipt.outboundFirewallRuleRemoved) errorCode ??= `${PREFIX}FIREWALL_CLEANUP_UNCONFIRMED`;
    }
    if (root !== null && (!installAttempted || receipt.uninstall)
        && (firewallName === null || receipt.outboundFirewallRuleRemoved)) {
      try {
        await safeOwnedRoot(root, rootIdentity);
        if (profile !== null) {
          await safeOwnedRoot(profile.root, profileIdentity);
          await snapshotWindowsFinalUpgradeProfile(profile.root);
          await rm(profile.root, { recursive: true, force: false });
          receipt.ownedProfileRemoved = true;
        }
        await rmdir(root); receipt.cleanup = true;
      } catch (error) { errorCode ??= fixedCode(error); }
    }
    if (errorCode === null && receipt.continuity && receipt.uninstall && receipt.cleanup
        && receipt.outboundFirewallRuleRemoved && receipt.ownedProfileRemoved) receipt.status = 'passed';
    else errorCode ??= `${PREFIX}INCOMPLETE`;
    receipt.errorCode = errorCode;
    try { await receiptHandle.writeFile(`${JSON.stringify(receipt, null, 2)}\n`); await receiptHandle.sync(); }
    finally { await receiptHandle.close(); }
  }
  if (errorCode !== null) throw Object.assign(new Error(errorCode), { code: errorCode });
  return Object.freeze(receipt);
}
