// Read-only admission of a current release candidate, not installed-app proof.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import distribution from '../../config/electron-production-distribution.cjs';
import { resolveSignedMacOSBundleVersion } from '../macos-bundle-version.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SOURCE = /^[a-f0-9]{40}$/u;
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;
const fail = reason => { throw Object.assign(new Error('MACOS_QUALIFICATION_IDENTITY_REFUSED'), { reason }); };

// Historical v1 remains the 0.1.20 route, including the signed credential lane.
// v2 retains the exact 0.1.26 -> 0.1.27 production-feed route.
// v3 separately admits the replacement 0.1.28 and its allocated provenance build.
// v4 admits only published 0.1.28 -> 0.1.29. Its predecessor manifest SHA-256 is
// 459b89538461b4249dc38e9bbcb5f7c6eb8f49b202856f3cc4f1db8a57650f89:
// https://github.com/adamallcock/tibotattle/releases/download/v0.1.28/release-manifest.json
// v5 admits only published 0.1.29 -> 0.1.30. Its predecessor manifest SHA-256 is
// 731b1ffe5d1c5fa9a8e38c23c439d2f77327fa045b25cf31da955a6834da446c:
// https://github.com/adamallcock/tibotattle/releases/download/v0.1.29/release-manifest.json
// v6 admits only published 0.1.30 -> 0.1.31. Its predecessor manifest SHA-256 is
// 55e976ef04b8193530d6a33580b16ae0cf1f35ac12bb643054dfbbe9965d6cfe:
// https://github.com/adamallcock/tibotattle/releases/download/v0.1.30/release-manifest.json
// The v5 installed receipts for runs 44948563976 and 44948682354 verified the
// signed 0.1.30 bundles and bind their ASAR digests to those exact DMGs.
// v7 admits only published 0.1.31 -> 0.1.32. Its predecessor manifest SHA-256 is
// b3cbec0c09dcb1920022f801dfb27d5d0b24f163489666433f844a983a6ee402:
// https://github.com/adamallcock/tibotattle/releases/download/v0.1.31/release-manifest.json
// The v6 installed receipts for runs 45927636861 and 45927662967 verified the
// signed 0.1.31 bundles and bind their ASAR digests to those exact DMGs.
// v8 admits only published 0.1.32 -> 0.1.33. Its predecessor manifest SHA-256 is
// 7253c882b48cb35d9ddf840dfd9800f09adeaf930332b998f53681ff2683efb1:
// https://github.com/adamallcock/tibotattle/releases/download/v0.1.32/release-manifest.json
// The v7 installed receipts for runs 48913166527 and 48913196621 verified the
// signed 0.1.32 bundles and bind their ASAR digests to those exact DMGs.
// v9 admits only published 0.1.33 -> 0.1.34. The predecessor manifest SHA-256 is
// cf52ccefbc10945cd31aa4d328cbbca361c4ec30107aa46f30e4c87523dff7a2:
// https://github.com/adamallcock/tibotattle/releases/download/v0.1.33/release-manifest.json
// v10 retains the 0.1.34 -> 0.1.35 candidate route. Its predecessor manifest SHA-256 is
// 2b68322b113719c8a1cd36d7a9f53c0cceecc36990939a75fd04220d8380b96b:
// https://github.com/adamallcock/tibotattle/releases/download/v0.1.34/release-manifest.json
// v11 admits the published 0.1.34 -> 0.1.36 route. The unpublished 0.1.35
// candidate is not a predecessor. The v10 historical route remains unchanged.
// v12 admits only published 0.1.36 -> 0.1.37. The predecessor manifest SHA-256 is
// 653ddd3716923fdbbbafd7aa4cfb3f4fec09aaa7f08cfb7c898256a5a13458cd:
// https://github.com/adamallcock/tibotattle/releases/download/v0.1.36/release-manifest.json
// The ASAR digests come from the signed bundles in the published ZIPs.
// ASAR hashes come from the published ZIPs bound by the pinned updater metadata.
// 0.1.26 DMGs/source are pinned by the immutable published manifest:
// https://github.com/adamallcock/tibotattle/releases/download/v0.1.26/release-manifest.json
// SHA-256 be65a83f8c1f060b7c5cf6141b6332c02df730dc1a2aac696442e4e433c123cc.
// Bundle/build metadata is also checked inside the signed, digest-verified DMG.
const LEGACY_UPDATE_SUCCESSORS = Object.freeze([
  '0.1.21', '0.1.22', '0.1.23', '0.1.24', '0.1.25', '0.1.26', '0.1.27', '0.1.28', '0.1.29',
]);
const PRODUCTION_UPDATE_PREDECESSORS = Object.freeze({
  'tibotattle-production-electron-update-intake-v1': Object.freeze({
    version: '0.1.20', sourceRevision: 'f518126a05a6d165b9617f6417a87219d7047273',
    buildNumber: '2026091104', bundleVersion: '2026091104',
    dmgSha256: Object.freeze({
      'darwin-arm64': '50a1b89aff696ef3323ab48284aa820af7aad504397fbe88831c29ace2479f30',
      'darwin-x64': 'a63ec06036ddbc5a0e70dc59c6520a8ad5baa8c7a3a0fc4d3713a7f1f1523ecd',
    }),
  }),
  'tibotattle-production-electron-update-intake-v2': Object.freeze({
    version: '0.1.26', sourceRevision: 'acfc385c95b49b8e1040cedfa857659b49a61d8d',
    buildNumber: '2026092701', bundleVersion: '1034', successorVersion: '0.1.27',
    dmgSha256: Object.freeze({
      'darwin-arm64': '7b5f66d91c9f1b8c1537505da860c67177d2b489ee6fb90d445d97c7e46cc9ec',
      'darwin-x64': '3806a1ce2650350b69faff759287c08a5f146acfb9c26e3b3b04abb5cf8896c3',
    }),
  }),
  'tibotattle-production-electron-update-intake-v3': Object.freeze({
    version: '0.1.26', sourceRevision: 'acfc385c95b49b8e1040cedfa857659b49a61d8d',
    buildNumber: '2026092701', bundleVersion: '1034', successorVersion: '0.1.28',
    successorBuildNumber: '2026100901',
    dmgSha256: Object.freeze({
      'darwin-arm64': '7b5f66d91c9f1b8c1537505da860c67177d2b489ee6fb90d445d97c7e46cc9ec',
      'darwin-x64': '3806a1ce2650350b69faff759287c08a5f146acfb9c26e3b3b04abb5cf8896c3',
    }),
  }),
  'tibotattle-production-electron-update-intake-v4': Object.freeze({
    version: '0.1.28', sourceRevision: 'bf84bc6c04372bb2cee64ef4a4f29981432fc3eb',
    buildNumber: '2026100901', bundleVersion: '1036', successorVersion: '0.1.29',
    successorBuildNumber: '2026102601',
    dmgSha256: Object.freeze({
      'darwin-arm64': 'e647bdcc545f43162ca1fa746b13ea2bb3125ec4e84e1860f51d057bc69f041f',
      'darwin-x64': 'cecd6cc5b9c68edbfc6764660356d792d772d0b18af1d1ae14d3135fa682ae92',
    }),
  }),
  'tibotattle-production-electron-update-intake-v5': Object.freeze({
    version: '0.1.29', sourceRevision: '905d9f9682ef472671eb87281fb35ead38711561',
    buildNumber: '2026102601', bundleVersion: '1037', successorVersion: '0.1.30',
    successorBuildNumber: '2026112101',
    dmgSha256: Object.freeze({
      'darwin-arm64': '4a4696bd297e31ad8a7ecce5e08b0fb6c639518c7199d6d69c05de8048e5af52',
      'darwin-x64': '462561a50ce102cf8d808fe540c7a0950261acf5b91e47c3b18f40696ceb1991',
    }),
  }),
  'tibotattle-production-electron-update-intake-v6': Object.freeze({
    version: '0.1.30', sourceRevision: '0bb1fa31932a56adeb54d8abbb17118d2e1d434f',
    buildNumber: '2026112101', bundleVersion: '1038', successorVersion: '0.1.31',
    successorBuildNumber: '2026112701',
    dmgSha256: Object.freeze({
      'darwin-arm64': '4fe4c2fef9739d37ea9f8c842808595bdf50db8bcd9ecaae059d5511e19bc05f',
      'darwin-x64': '42354eddb492c69af9f3ce577e0cc1d8aff51d14e84e6c16cb3ee7cdbfe773bc',
    }),
    asarSha256: Object.freeze({
      'darwin-arm64': 'b8c0653faa15eeaa82f6bb9c9906b9823e627456cb6de4673d2dc320da923647',
      'darwin-x64': '16500b99ee4fe665cc7a972d8ef3de5ee4d7a3beeacf81f92063cdbc0f14f028',
    }),
  }),
  'tibotattle-production-electron-update-intake-v7': Object.freeze({
    version: '0.1.31', sourceRevision: 'a8a650092ca371db9df54279b86c34b947636909',
    buildNumber: '2026112701', bundleVersion: '1039', successorVersion: '0.1.32',
    successorBuildNumber: '2026121101',
    dmgSha256: Object.freeze({
      'darwin-arm64': '3df9846309d1cbb775d05e3b3cb7621544be60c05fcb7c7b8d4190f193c25322',
      'darwin-x64': '1492b6bdc4b867d52fe54675b93179e0129681ed434f95530859009c4d5ee8a8',
    }),
    asarSha256: Object.freeze({
      'darwin-arm64': '1d099315ffc01c9d162020337fb42861a4552b302ce115ab26de03076c7d8df5',
      'darwin-x64': 'ce1d0b7ffd8f0cf42707adfbf0e4c073058bcb1adcbc7219b83109992dfc13ab',
    }),
  }),
  'tibotattle-production-electron-update-intake-v8': Object.freeze({
    version: '0.1.32', sourceRevision: 'fc25629cf72ad9a2cd2f0a87f31c94a8befff2f5',
    buildNumber: '2026121101', bundleVersion: '1040', successorVersion: '0.1.33',
    successorBuildNumber: '2026122001',
    dmgSha256: Object.freeze({
      'darwin-arm64': 'b5cb0e9853c6f577baa0e761f3dbd708ec338250482dc9cfc7f6007f2022ac88',
      'darwin-x64': 'fea1e72a6599e1a0e69b0fefa17742c5f4f72254de3b01e6ec8c556add9149fc',
    }),
    asarSha256: Object.freeze({
      'darwin-arm64': 'f46d49186bfeb5db976e0cd915ff3dd369e0a0ef62bfd4e2d6809ab56e2f40f5',
      'darwin-x64': '84e424d46d8ec8fa9b103c6c08d46fa845c5adda4c3ae7ff8da7ba969c8396cc',
    }),
  }),
  'tibotattle-production-electron-update-intake-v9': Object.freeze({
    version: '0.1.33', sourceRevision: 'cf09da61432c54edae1a1a18afbc8e30f37d1d4c',
    buildNumber: '2026122001', bundleVersion: '1041', successorVersion: '0.1.34',
    successorBuildNumber: '2026122101',
    dmgSha256: Object.freeze({
      'darwin-arm64': '29751b5c907e431f6e4d745895c1e88f9dca2b94dfa2a67d4d287028be509f21',
      'darwin-x64': 'b88e2b1425751b385bcb7f4cf713ec75397120261f8439547849e6d0348fdf43',
    }),
    asarSha256: Object.freeze({
      'darwin-arm64': 'ea434e463bd460d8bf685504c75f5024683a8521bd6a101729ce470a3b4498f3',
      'darwin-x64': 'c0407eddf2bcde26671a8f759f8f50eda0d16d4f041727a67775e8e8dbe2492b',
    }),
  }),
  'tibotattle-production-electron-update-intake-v10': Object.freeze({
    version: '0.1.34', sourceRevision: '9ca2c1f9dece0bdf1331142ea352fb2ea57d6986',
    buildNumber: '2026122101', bundleVersion: '1042', successorVersion: '0.1.35',
    successorBuildNumber: '2026122701',
    dmgSha256: Object.freeze({
      'darwin-arm64': 'ac74fa089ace84bb4592f581f19d0ed1f653aa4c8f948bb2d203fdc2055e4be6',
      'darwin-x64': 'cfa06c41281ec8fd0fc585bd5f35de037633a4888a84c4c3339481ce867e4fa2',
    }),
    asarSha256: Object.freeze({
      'darwin-arm64': '16c7c6fad5450dcb2d3fd88bf77c9d79eb5c7f9a4bf956e644092b70093a99de',
      'darwin-x64': 'cfeb3a3b1d2bc652f16a09b1096f7a48dd28a39cff370c233d171f9545547e4c',
    }),
  }),
  'tibotattle-production-electron-update-intake-v11': Object.freeze({
    version: '0.1.34', sourceRevision: '9ca2c1f9dece0bdf1331142ea352fb2ea57d6986',
    buildNumber: '2026122101', bundleVersion: '1042', successorVersion: '0.1.36',
    successorBuildNumber: '2026122801',
    dmgSha256: Object.freeze({
      'darwin-arm64': 'ac74fa089ace84bb4592f581f19d0ed1f653aa4c8f948bb2d203fdc2055e4be6',
      'darwin-x64': 'cfa06c41281ec8fd0fc585bd5f35de037633a4888a84c4c3339481ce867e4fa2',
    }),
    asarSha256: Object.freeze({
      'darwin-arm64': '16c7c6fad5450dcb2d3fd88bf77c9d79eb5c7f9a4bf956e644092b70093a99de',
      'darwin-x64': 'cfeb3a3b1d2bc652f16a09b1096f7a48dd28a39cff370c233d171f9545547e4c',
    }),
  }),
  'tibotattle-production-electron-update-intake-v12': Object.freeze({
    version: '0.1.36', sourceRevision: '35de035ecf32eb98ed72db00599efc9c599d5e16',
    buildNumber: '2026122801', bundleVersion: '1044', successorVersion: '0.1.37',
    successorBuildNumber: '2026123001',
    dmgSha256: Object.freeze({
      'darwin-arm64': '32582f217b3aedd1299de7398c32cbb477ce190d4cdd31afd92ace72e1c37657',
      'darwin-x64': '7156d979f2e4b8a9c7a1db3963925331d0dc15410585c72e7c9050de290ba903',
    }),
    asarSha256: Object.freeze({
      'darwin-arm64': '773de794d11286ab07b3ae5510fbadff1f93f568b021432d56cf74fdba9291b8',
      'darwin-x64': 'fdbf7e80795c84e0a426236d80569e3c4e0707cff9504455d1ff5200cef8df01',
    }),
  }),
});

export function resolveMacOSProductionUpdatePredecessor({ schemaVersion, version, buildNumber,
  target, predecessorAsarSha256 } = {}) {
  if (typeof schemaVersion !== 'string' || !Object.hasOwn(PRODUCTION_UPDATE_PREDECESSORS, schemaVersion)) fail('update_profile');
  const predecessor = PRODUCTION_UPDATE_PREDECESSORS[schemaVersion];
  if (predecessor.successorVersion && version !== predecessor.successorVersion) fail('update_profile');
  if (!predecessor.successorVersion && version !== undefined && !LEGACY_UPDATE_SUCCESSORS.includes(version)) fail('update_profile');
  if (predecessor.successorBuildNumber && buildNumber !== predecessor.successorBuildNumber) fail('update_profile');
  if (predecessor.asarSha256 && (!Object.hasOwn(predecessor.asarSha256, target)
    || predecessorAsarSha256 !== predecessor.asarSha256[target])) fail('update_predecessor_asar');
  return predecessor;
}

/** Use the existing source-preparation receipt; never allocate a build here. */
export function deriveMacOSQualificationIdentity({ sourceCandidate, sourceRevision, target,
  packageVersion, sourceVersion, resolveBundleVersion = resolveSignedMacOSBundleVersion } = {}) {
  if (!plain(sourceCandidate) || !['darwin-arm64', 'darwin-x64'].includes(target)
    || typeof sourceRevision !== 'string' || !SOURCE.test(sourceRevision)
    || sourceCandidate.schemaVersion !== 'tibotattle-electron-production-source-candidate-v1'
    || sourceCandidate.status !== 'production_source_staged'
    || Object.hasOwn(sourceCandidate, 'packagingProfile') || Object.hasOwn(sourceCandidate, 'rehearsal')) fail('source_candidate');
  if (typeof packageVersion !== 'string' || sourceVersion !== packageVersion
    || sourceCandidate.version !== packageVersion) fail('version');
  const bundleVersion = resolveBundleVersion(packageVersion, 'stable');
  if (bundleVersion === null) fail('bundle_allocation');
  const { buildNumber } = sourceCandidate;
  if (typeof buildNumber !== 'string' || !distribution.PRODUCTION_ELECTRON_BUILD_NUMBER_PATTERN.test(buildNumber)) fail('build_number');
  if (sourceCandidate.sourceRevision !== sourceRevision || sourceCandidate.target !== target
    || sourceCandidate.updateFeed !== distribution.productionElectronFeedForTarget(target)) fail('source_candidate');
  const environment = sourceCandidate.builderEnvironment;
  if (!plain(environment) || Object.keys(environment).length !== 4
    || environment.TIBOTATTLE_ELECTRON_SOURCE_REVISION !== sourceRevision
    || environment.TIBOTATTLE_ELECTRON_BUILD_NUMBER !== buildNumber
    || environment.TIBOTATTLE_ELECTRON_TARGET !== target
    || environment.TIBOTATTLE_ELECTRON_VERSION !== packageVersion) fail('builder_identity');
  return Object.freeze({ version: packageVersion, bundleVersion, buildNumber, sourceRevision, target });
}

export function assertMacOSQualificationIdentity(identity, context) {
  if (!plain(identity)) fail('intake');
  const expected = deriveMacOSQualificationIdentity(context);
  for (const [key, value] of Object.entries(expected)) {
    if (identity[key] !== value) fail(key);
  }
  return expected;
}

function git(root, args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 10000,
      maxBuffer: 128 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { fail('source_checkout'); }
}

/** Keep the qualification runner distinct from the frozen application source. */
export function preflightMacOSQualification({ identity, sourceCandidate, runnerRevision,
  sourceRevision, target, repositoryRoot = ROOT } = {}) {
  if (typeof runnerRevision !== 'string' || !SOURCE.test(runnerRevision)
    || typeof sourceRevision !== 'string' || !SOURCE.test(sourceRevision)
    || git(repositoryRoot, ['rev-parse', 'HEAD']) !== runnerRevision) fail('runner_revision');
  git(repositoryRoot, ['merge-base', '--is-ancestor', sourceRevision, runnerRevision]);
  let current, source;
  try {
    current = JSON.parse(readFileSync(resolve(repositoryRoot, 'package.json'), 'utf8'));
    source = JSON.parse(git(repositoryRoot, ['show', `${sourceRevision}:package.json`]));
  } catch { fail('package_manifest'); }
  if (![current, source].every(value => value?.name === 'app-usagemonitor' && value.type === 'module')) fail('package_manifest');
  // Detect a changed working-tree manifest without rejecting unrelated private
  // output directories. The workflow checkout itself is pinned to runnerRevision.
  if (git(repositoryRoot, ['show', `${runnerRevision}:package.json`]) !==
    readFileSync(resolve(repositoryRoot, 'package.json'), 'utf8').trim()) fail('package_manifest');
  return assertMacOSQualificationIdentity(identity, { sourceCandidate, sourceRevision, target,
    packageVersion: current.version, sourceVersion: source.version });
}

/** Existing workflow JSON envelopes carry the source receipt without expanding
 * the harness intake, or creating another release/build-number ledger. */
export function parseMacOSQualificationEnvelope(serialized) {
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > 64 * 1024) fail('intake_size');
  let envelope;
  try { envelope = JSON.parse(serialized); } catch { fail('intake'); }
  if (!plain(envelope) || !plain(envelope.sourceCandidate)) fail('source_candidate');
  const { sourceCandidate, ...identity } = envelope;
  return { identity, sourceCandidate };
}

export function preflightMacOSQualificationEnvironment(lane, environment = process.env) {
  const keys = {
    'empty-profile': ['runnerRevision', 'target', 'sourceRevision', 'version', 'bundleVersion', 'buildNumber', 'dmgSha256', 'asarSha256'],
    sparkle: ['version', 'bundleVersion', 'buildNumber'],
    'production-update': ['schemaVersion', 'target', 'sourceRevision', 'buildNumber', 'version', 'bundleVersion',
      'dmgSha256', 'asarSha256', 'zipSha256', 'feedSha256', 'predecessorAsarSha256'],
  }[lane];
  if (!keys) fail('lane');
  const { identity, sourceCandidate } = parseMacOSQualificationEnvelope(
    lane === 'empty-profile' ? environment.EMPTY_PROFILE_INTAKE : environment.SELECTED_IDENTITY);
  if (Object.keys(identity).length !== keys.length || !keys.every(key => typeof identity[key] === 'string')
    || Object.entries(identity).some(([key, value]) => key.endsWith('Sha256') && !/^[a-f0-9]{64}$/u.test(value))) fail('intake');
  if (lane === 'production-update') resolveMacOSProductionUpdatePredecessor(identity);
  const runnerRevision = lane === 'empty-profile' ? identity.runnerRevision : environment.SELECTED_RUNNER;
  const sourceRevision = lane === 'sparkle' ? environment.SELECTED_SOURCE : identity.sourceRevision;
  if (runnerRevision !== environment.GITHUB_SHA) fail('runner_revision');
  preflightMacOSQualification({
    identity: lane === 'sparkle' ? { ...identity, sourceRevision, target: environment.SELECTED_TARGET } : identity,
    sourceCandidate, sourceRevision, runnerRevision, target: environment.SELECTED_TARGET,
  });
  return identity;
}
