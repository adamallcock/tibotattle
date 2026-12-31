// Closed admission for one public predecessor and one immutable final package.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { productionElectronCandidatePlan } from '../package-electron-production.mjs';

export const LINUX_FINAL_CONFIRMATION = 'RUN_DISPOSABLE_FINAL_LINUX_LIFECYCLE';
export const LINUX_FINAL_SCHEMA = 'tibotattle-linux-final-lifecycle-intake-v1';
export const LINUX_FINAL_SCHEMA_V2 = 'tibotattle-linux-final-lifecycle-intake-v2';
export const LINUX_FINAL_SCHEMA_V3 = 'tibotattle-linux-final-lifecycle-intake-v3';
export const LINUX_FINAL_SCHEMA_V4 = 'tibotattle-linux-final-lifecycle-intake-v4';
export const LINUX_FINAL_SCHEMA_V5 = 'tibotattle-linux-final-lifecycle-intake-v5';
export const LINUX_FINAL_SCHEMA_V6 = 'tibotattle-linux-final-lifecycle-intake-v6';
export const LINUX_FINAL_SCHEMA_V7 = 'tibotattle-linux-final-lifecycle-intake-v7';
export const LINUX_FINAL_SCHEMA_V8 = 'tibotattle-linux-final-lifecycle-intake-v8';
export const LINUX_FINAL_SCHEMA_V9 = 'tibotattle-linux-final-lifecycle-intake-v9';
export const LINUX_FINAL_SCHEMA_V10 = 'tibotattle-linux-final-lifecycle-intake-v10';
export const LINUX_FINAL_SCHEMA_V11 = 'tibotattle-linux-final-lifecycle-intake-v11';
const FINAL_RELEASES = Object.freeze({
  [LINUX_FINAL_SCHEMA]: Object.freeze({ version: '0.1.27', buildNumber: '2026100301',
    lifecycleSchema: 'tibotattle-linux-final-installed-lifecycle-v1',
    publicPredecessorUpdate: 'exact_published_0.1.26_to_final_0.1.27' }),
  [LINUX_FINAL_SCHEMA_V2]: Object.freeze({ version: '0.1.28', buildNumber: '2026100901',
    lifecycleSchema: 'tibotattle-linux-final-installed-lifecycle-v2',
    publicPredecessorUpdate: 'exact_published_0.1.26_to_final_0.1.28' }),
  [LINUX_FINAL_SCHEMA_V3]: Object.freeze({ version: '0.1.29', buildNumber: '2026102601',
    lifecycleSchema: 'tibotattle-linux-final-installed-lifecycle-v3',
    publicPredecessorUpdate: 'exact_published_0.1.28_to_final_0.1.29' }),
  [LINUX_FINAL_SCHEMA_V4]: Object.freeze({ version: '0.1.30', buildNumber: '2026112101',
    lifecycleSchema: 'tibotattle-linux-final-installed-lifecycle-v4',
    publicPredecessorUpdate: 'exact_published_0.1.29_to_final_0.1.30' }),
  [LINUX_FINAL_SCHEMA_V5]: Object.freeze({ version: '0.1.31', buildNumber: '2026112701',
    lifecycleSchema: 'tibotattle-linux-final-installed-lifecycle-v5',
    publicPredecessorUpdate: 'exact_published_0.1.30_to_final_0.1.31' }),
  [LINUX_FINAL_SCHEMA_V6]: Object.freeze({ version: '0.1.32', buildNumber: '2026121101',
    lifecycleSchema: 'tibotattle-linux-final-installed-lifecycle-v6',
    publicPredecessorUpdate: 'exact_published_0.1.31_to_final_0.1.32' }),
  [LINUX_FINAL_SCHEMA_V7]: Object.freeze({ version: '0.1.33', buildNumber: '2026122001',
    lifecycleSchema: 'tibotattle-linux-final-installed-lifecycle-v7',
    publicPredecessorUpdate: 'exact_published_0.1.32_to_final_0.1.33' }),
  [LINUX_FINAL_SCHEMA_V8]: Object.freeze({ version: '0.1.34', buildNumber: '2026122101',
    lifecycleSchema: 'tibotattle-linux-final-installed-lifecycle-v8',
    publicPredecessorUpdate: 'exact_published_0.1.33_to_final_0.1.34' }),
  [LINUX_FINAL_SCHEMA_V9]: Object.freeze({ version: '0.1.35', buildNumber: '2026122701',
    lifecycleSchema: 'tibotattle-linux-final-installed-lifecycle-v9',
    publicPredecessorUpdate: 'exact_published_0.1.34_to_final_0.1.35' }),
  [LINUX_FINAL_SCHEMA_V10]: Object.freeze({ version: '0.1.36', buildNumber: '2026122801',
    lifecycleSchema: 'tibotattle-linux-final-installed-lifecycle-v10',
    publicPredecessorUpdate: 'exact_published_0.1.34_to_final_0.1.36' }),
  [LINUX_FINAL_SCHEMA_V11]: Object.freeze({ version: '0.1.37', buildNumber: '2026123001',
    lifecycleSchema: 'tibotattle-linux-final-installed-lifecycle-v11',
    publicPredecessorUpdate: 'exact_published_0.1.36_to_final_0.1.37' }),
});
export const LINUX_FINAL_INPUT = '.release-build/linux-final-qualification';
export const LINUX_FINAL_PREDECESSOR = Object.freeze({
  version: '0.1.26', sourceRevision: 'acfc385c95b49b8e1040cedfa857659b49a61d8d',
  file: 'TiboTattle-0.1.26-linux-x86_64.AppImage', bytes: 130763167,
  sha256: '9d2ac0430e556e4aca1e03e1e4bef65a872e998335cc30b83b31a08e8fd897fd',
  manifestSha256: 'be65a83f8c1f060b7c5cf6141b6332c02df730dc1a2aac696442e4e433c123cc',
});
export const LINUX_FINAL_PREDECESSOR_V2 = Object.freeze({
  version: '0.1.28', sourceRevision: 'bf84bc6c04372bb2cee64ef4a4f29981432fc3eb',
  file: 'TiboTattle-0.1.28-linux-x86_64.AppImage', bytes: 132501565,
  sha256: '0dacbd7a0b4d34e24b04029602798729435d44cb856039021d4db64141e8aaa4',
  manifestSha256: '459b89538461b4249dc38e9bbcb5f7c6eb8f49b202856f3cc4f1db8a57650f89',
});
// Digests match GitHub's immutable release metadata and the exact published manifest.
export const LINUX_FINAL_PREDECESSOR_V3 = Object.freeze({
  version: '0.1.29', sourceRevision: '905d9f9682ef472671eb87281fb35ead38711561',
  file: 'TiboTattle-0.1.29-linux-x86_64.AppImage', bytes: 133072454,
  sha256: 'ec40445c6a875ac6581a16df78b554f88481a18e05bc3aacd815088740d993ac',
  manifestSha256: '731b1ffe5d1c5fa9a8e38c23c439d2f77327fa045b25cf31da955a6834da446c',
});
export const LINUX_FINAL_PREDECESSOR_V4 = Object.freeze({
  version: '0.1.30', sourceRevision: '0bb1fa31932a56adeb54d8abbb17118d2e1d434f',
  file: 'TiboTattle-0.1.30-linux-x86_64.AppImage', bytes: 133081241,
  sha256: 'f847d70ccd074009b69c466f86737d18ae35559f8c474001d4556fd65b8804c0',
  manifestSha256: '55e976ef04b8193530d6a33580b16ae0cf1f35ac12bb643054dfbbe9965d6cfe',
});
export const LINUX_FINAL_PREDECESSOR_V5 = Object.freeze({
  version: '0.1.31', sourceRevision: 'a8a650092ca371db9df54279b86c34b947636909',
  file: 'TiboTattle-0.1.31-linux-x86_64.AppImage', bytes: 133089227,
  sha256: '1ddf2165391a6ad080e19e542a97d3085d6ff38011adb0bcc545fb6794dee260',
  manifestSha256: 'b3cbec0c09dcb1920022f801dfb27d5d0b24f163489666433f844a983a6ee402',
});
export const LINUX_FINAL_PREDECESSOR_V6 = Object.freeze({
  version: '0.1.32', sourceRevision: 'fc25629cf72ad9a2cd2f0a87f31c94a8befff2f5',
  file: 'TiboTattle-0.1.32-linux-x86_64.AppImage', bytes: 133097250,
  sha256: '4a1ef7f3c607ebc06abcafb688160890ad7da9e842de1b4448fa016838f2c30e',
  manifestSha256: '7253c882b48cb35d9ddf840dfd9800f09adeaf930332b998f53681ff2683efb1',
});
export const LINUX_FINAL_PREDECESSOR_V7 = Object.freeze({
  version: '0.1.33', sourceRevision: 'cf09da61432c54edae1a1a18afbc8e30f37d1d4c',
  file: 'TiboTattle-0.1.33-linux-x86_64.AppImage', bytes: 133109511,
  sha256: '958a2fd092699517180fdee440ba42d295219741be57bf389fba0470a81ccea4',
  manifestSha256: 'cf52ccefbc10945cd31aa4d328cbbca361c4ec30107aa46f30e4c87523dff7a2',
});
export const LINUX_FINAL_PREDECESSOR_V8 = Object.freeze({
  version: '0.1.34', sourceRevision: '9ca2c1f9dece0bdf1331142ea352fb2ea57d6986',
  file: 'TiboTattle-0.1.34-linux-x86_64.AppImage', bytes: 133203692,
  sha256: '42eafd1e95ae22e801c83b1bf55e5b84fbfa56ddd139c5bb3a1435399b5d10f1',
  manifestSha256: '2b68322b113719c8a1cd36d7a9f53c0cceecc36990939a75fd04220d8380b96b',
});
// Exact public v0.1.36 AppImage and release-manifest identities.
export const LINUX_FINAL_PREDECESSOR_V9 = Object.freeze({
  version: '0.1.36', sourceRevision: '35de035ecf32eb98ed72db00599efc9c599d5e16',
  file: 'TiboTattle-0.1.36-linux-x86_64.AppImage', bytes: 133211946,
  sha256: '0dffaf6b1188f449e9170249cc81353cba6e8b3df14c8c100ae7e6f510310525',
  manifestSha256: '653ddd3716923fdbbbafd7aa4cfb3f4fec09aaa7f08cfb7c898256a5a13458cd',
});
const FINAL_PREDECESSORS = Object.freeze({
  [LINUX_FINAL_SCHEMA]: LINUX_FINAL_PREDECESSOR,
  [LINUX_FINAL_SCHEMA_V2]: LINUX_FINAL_PREDECESSOR,
  [LINUX_FINAL_SCHEMA_V3]: LINUX_FINAL_PREDECESSOR_V2,
  [LINUX_FINAL_SCHEMA_V4]: LINUX_FINAL_PREDECESSOR_V3,
  [LINUX_FINAL_SCHEMA_V5]: LINUX_FINAL_PREDECESSOR_V4,
  [LINUX_FINAL_SCHEMA_V6]: LINUX_FINAL_PREDECESSOR_V5,
  [LINUX_FINAL_SCHEMA_V7]: LINUX_FINAL_PREDECESSOR_V6,
  [LINUX_FINAL_SCHEMA_V8]: LINUX_FINAL_PREDECESSOR_V7,
  [LINUX_FINAL_SCHEMA_V9]: LINUX_FINAL_PREDECESSOR_V8,
  [LINUX_FINAL_SCHEMA_V10]: LINUX_FINAL_PREDECESSOR_V8,
  [LINUX_FINAL_SCHEMA_V11]: LINUX_FINAL_PREDECESSOR_V9,
});
export const LINUX_FINAL_FEED = 'https://updates.tibotattle.com/electron/stable/linux-x64';
export const linuxFinalFailure = code => { throw Object.assign(new Error(`LINUX_FINAL_LIFECYCLE_${code}`), { code: `LINUX_FINAL_LIFECYCLE_${code}` }); };
const fail = linuxFinalFailure;
const SHA = /^[a-f0-9]{40}$/u, HASH = /^[a-f0-9]{64}$/u;
export const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join() === [...keys].sort().join();
export const sha256 = value => createHash('sha256').update(value).digest('hex');

/** Each intake and lifecycle schema retains its original release meaning. */
export function resolveLinuxFinalRelease({ schemaVersion, version, buildNumber } = {}) {
  const release = typeof schemaVersion === 'string' && Object.hasOwn(FINAL_RELEASES, schemaVersion)
    ? FINAL_RELEASES[schemaVersion] : null;
  if (!release || version !== release.version || buildNumber !== release.buildNumber) fail('INTAKE_INVALID');
  return release;
}
export function resolveLinuxFinalPredecessor(intake) {
  resolveLinuxFinalRelease(intake);
  return FINAL_PREDECESSORS[intake.schemaVersion];
}
export function validateLinuxFinalIntake(value) {
  const keys = ['schemaVersion', 'runnerRevision', 'sourceRevision', 'version', 'buildNumber',
    'packageRunId', 'packageRunnerRevision', 'sourceCandidateSha256', 'packageReceiptSha256',
    'artifactSha256', 'artifactBytes', 'asarSha256', 'executableSha256', 'sourceCandidate'];
  if (!exactKeys(value, keys)
    || !['runnerRevision', 'sourceRevision', 'packageRunnerRevision'].every(k => SHA.test(value[k] ?? ''))
    || !['sourceCandidateSha256', 'packageReceiptSha256', 'artifactSha256', 'asarSha256', 'executableSha256'].every(k => HASH.test(value[k] ?? ''))
    || typeof value.packageRunId !== 'string' || !/^[1-9][0-9]{0,14}$/u.test(value.packageRunId)
    || !Number.isSafeInteger(value.artifactBytes) || value.artifactBytes < 4096 || value.artifactBytes > 1024 ** 3) fail('INTAKE_INVALID');
  const release = resolveLinuxFinalRelease(value);
  const plan = productionElectronCandidatePlan({ target: 'linux-x64', sourceRevision: value.sourceRevision,
    buildNumber: value.buildNumber, hostPlatform: 'linux', hostArchitecture: 'x64' });
  // The closed historical route must not inherit the running checkout's newer
  // marketing version. This only constructs the expected shape; no receipt is
  // changed, and execute preflight still requires both Git manifests to match.
  if (!isDeepStrictEqual(value.sourceCandidate, { ...plan, version: release.version,
    builderEnvironment: { ...plan.builderEnvironment, TIBOTATTLE_ELECTRON_VERSION: release.version },
    status: 'production_source_staged',
    stagedManifest: 'app/package.json', runtimeManifest: 'app/electron-runtime-manifest.json' })) fail('SOURCE_CANDIDATE_INVALID');
  return value;
}
export function parseLinuxFinalIntake(serialized) {
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > 64 * 1024) fail('INTAKE_INVALID');
  let value; try { value = JSON.parse(serialized); } catch { fail('INTAKE_INVALID'); }
  return validateLinuxFinalIntake(value);
}
export function preflightLinuxFinalIntake(environment = process.env, { repositoryRoot = process.cwd() } = {}) {
  const intake = parseLinuxFinalIntake(environment.LINUX_FINAL_INTAKE);
  if (intake.runnerRevision !== environment.GITHUB_SHA
    || !['plan', 'execute'].includes(environment.SELECTED_MODE)
    || environment.SELECTED_CONFIRMATION !== (environment.SELECTED_MODE === 'execute' ? LINUX_FINAL_CONFIRMATION : '')) fail('CONFIRMATION_INVALID');
  const git = args => {
    try { return execFileSync('git', args, { cwd: repositoryRoot, encoding: 'utf8', timeout: 10000, maxBuffer: 131072, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { fail('RUNNER_INVALID'); }
  };
  if (git(['rev-parse', 'HEAD']) !== intake.runnerRevision) fail('RUNNER_INVALID');
  git(['merge-base', '--is-ancestor', intake.sourceRevision, intake.runnerRevision]);
  const manifest = readFileSync(resolve(repositoryRoot, 'package.json'), 'utf8').trim();
  if (git(['show', `${intake.runnerRevision}:package.json`]) !== manifest
    || JSON.parse(manifest).version !== intake.version
    || JSON.parse(git(['show', `${intake.sourceRevision}:package.json`])).version !== intake.version) fail('VERSION_INVALID');
  return intake;
}
export function linuxFinalArtifactName(intake) {
  return `electron-linux-production-package-${intake.sourceRevision}-runner-${intake.packageRunnerRevision}`;
}
export function validateLinuxFinalPackageRun(value, intake) {
  if (String(value?.id) !== intake.packageRunId || value.event !== 'workflow_dispatch'
    || value.path !== '.github/workflows/electron-linux-production-package.yml'
    || value.head_sha !== intake.packageRunnerRevision || value.status !== 'completed'
    || value.conclusion !== 'success' || value.repository?.full_name !== 'adamallcock/tibotattle') fail('PACKAGE_RUN_INVALID');
}
export function validateLinuxFinalPackageReceipt(value, intake, sourceBytes) {
  if (sha256(sourceBytes) !== intake.sourceCandidateSha256
    || !isDeepStrictEqual(JSON.parse(sourceBytes), intake.sourceCandidate)
    || !exactKeys(value, ['schemaVersion', 'workflowRunnerRevision', 'sourceRevision', 'version', 'buildNumber', 'target',
      'sourceCandidateSha256', 'appUpdate', 'artifact', 'manifest', 'signingRequired', 'published', 'nativeRuntimeQualification'])
    || value.schemaVersion !== 'tibotattle-linux-production-package-v1'
    || value.workflowRunnerRevision !== intake.packageRunnerRevision
    || value.sourceRevision !== intake.sourceRevision || value.version !== intake.version
    || value.buildNumber !== intake.buildNumber || value.target !== 'linux-x64'
    || value.sourceCandidateSha256 !== intake.sourceCandidateSha256 || value.signingRequired !== false
    || value.published !== false || value.nativeRuntimeQualification !== 'separate_evidence_required'
    || !exactKeys(value.artifact, ['file', 'bytes', 'sha256', 'sha512'])
    || value.artifact.file !== `TiboTattle-${intake.version}-linux-x86_64.AppImage`
    || value.artifact.bytes !== intake.artifactBytes || value.artifact.sha256 !== intake.artifactSha256
    || !/^[A-Za-z0-9+/]{86}==$/u.test(value.artifact.sha512 ?? '')) fail('PACKAGE_RECEIPT_INVALID');
  return value;
}
export function validateLinuxFinalPair(value, runnerRevision) {
  if (!exactKeys(value, ['schemaVersion', 'intake', 'predecessorManifestSha256', 'images'])
    || value.schemaVersion !== 'tibotattle-linux-final-artifact-pair-v1'
    || !exactKeys(value.images, ['current', 'next'])) fail('PAIR_INVALID');
  const intake = validateLinuxFinalIntake(value.intake);
  const predecessor = resolveLinuxFinalPredecessor(intake);
  if (value.predecessorManifestSha256 !== predecessor.manifestSha256) fail('PAIR_INVALID');
  if (intake.runnerRevision !== runnerRevision) fail('RUNNER_INVALID');
  for (const role of ['current', 'next']) {
    const row = value.images[role];
    if (!exactKeys(row, ['file', 'version', 'sourceRevision', 'bytes', 'sha256', 'sha512', 'asarSha256', 'executableSha256'])
      || row.file !== `${role}.AppImage` || !HASH.test(row.asarSha256 ?? '') || !HASH.test(row.executableSha256 ?? '')
      || !/^[A-Za-z0-9+/]{86}==$/u.test(row.sha512 ?? '')) fail('PAIR_INVALID');
  }
  const previous = value.images.current, next = value.images.next;
  for (const key of ['version', 'sourceRevision', 'bytes', 'sha256']) if (previous[key] !== predecessor[key]) fail('PREDECESSOR_INVALID');
  if (next.version !== intake.version || next.sourceRevision !== intake.sourceRevision || next.bytes !== intake.artifactBytes
    || next.sha256 !== intake.artifactSha256 || next.asarSha256 !== intake.asarSha256
    || next.executableSha256 !== intake.executableSha256) fail('FINAL_BYTES_INVALID');
  return value;
}
