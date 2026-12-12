import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readElectronSitePublication, readPublishedElectronSiteRelease, renderElectronSiteDocumentation, renderElectronSiteDownloads } from '../scripts/lib/electron-public-site.mjs';
import { identityDigest } from '../scripts/lib/release-operation.mjs';
import { validateCanonicalManifest } from '../scripts/release-evidence-policy.js';
import { RELEASE_EVIDENCE_SCHEMA_VERSION } from '../config/release-evidence.js';
import { buildPublicReleaseSite, parseArgs } from '../scripts/build-public-release-site.js';
import {
  inspectWebReleaseScope, verifyWebReleaseCoordinatedModelCatalogProof, verifyWebReleaseReceipt,
  writeWebReleaseReceipt, MODEL_CATALOG_BROWSER_MIRROR_PATH, MODEL_CATALOG_CANONICAL_PATH,
  WEB_RELEASE_MANIFEST_PATH,
} from '../scripts/web-release-lane.js';
import {
  buildPublicModelCatalogMirror, COORDINATED_PUBLIC_CATALOG_PATH,
} from '../scripts/generate-telemetry-browser-mirror.js';
import {
  createPublicReleaseSourceProvenance, PUBLIC_RELEASE_MANIFEST_SCHEMA,
} from '../scripts/public-release-provenance.js';

const hash = b => createHash('sha256').update(b).digest('hex');
// Synthetic PNG/JPEG bytes only; no rendered or hand-copied card enters the repository.
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii'), length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length); checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, checksum]);
}
function grayscalePng(width, height) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))), pngChunk('IEND', Buffer.alloc(0))]);
}
const SOURCE_SOCIAL_ALT = 'The TiboTattle homepage: the community-fitted seven-day Codex allowance in API-equivalent dollars, with its plausible range and daily history, beside the macOS download';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'electron-site-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const origin='https://updates.tibotattle.com', targets=[];
  for (const target of ['darwin-arm64','darwin-x64','win32-x64','linux-x64']) {
    await mkdir(join(root,target));
    const name=target.startsWith('darwin-') ? `TiboTattle-0.1.20-mac-${target.slice(7)}.dmg` : target==='win32-x64' ? 'TiboTattle-0.1.20-Windows-x64.exe' : 'TiboTattle-0.1.20-linux-x86_64.AppImage';
    const object=async name=>{const bytes=Buffer.from('synthetic '+name);await writeFile(join(root,target,name),bytes);return {objectKey:`electron/stable/${target}/${name}`,localPath:`${target}/${name}`,sha256:hash(bytes),bytes:bytes.length};};
    targets.push({target,feedURL:`${origin}/electron/stable/${target}`,artifacts:[await object(name)],feed:await object('latest.yml')});
  }
  const plan={schemaVersion:'tibotattle-electron-stable-publication-plan-v1',origin,version:'0.1.20',buildNumber:'2026091002',sourceRevision:'1'.repeat(40),status:'local_bytes_bound',published:false,targets};
  const planPath=join(root,'plan.json');await writeFile(planPath,JSON.stringify(plan));
  return {root,plan,planPath,options:{planPath,artifactRoot:root,approvedPlanSha256:identityDigest(plan)}};
}
async function publishedFixture(t, commit = '1'.repeat(40)) {
  const root = await mkdtemp(join(tmpdir(), 'electron-published-site-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const version = '0.1.20', tag = `v${version}`;
  const repository = 'https://github.com/adamallcock/tibotattle';
  const source = { version, tag, commit, repository };
  const specs = [
    ['linux', 'x64', 'appimage', `TiboTattle-${version}-linux-x86_64.AppImage`],
    ['macos', 'arm64', 'dmg', `TiboTattle-${version}-mac-arm64.dmg`],
    ['macos', 'x64', 'dmg', `TiboTattle-${version}-mac-x64.dmg`],
    ['windows', 'x64', 'exe', `TiboTattle-${version}-Windows-x64.exe`],
  ];
  const artifacts = specs.map(([platform, architecture, format, fileName]) => {
    const bytes = Buffer.byteLength(fileName);
    const sha256 = hash(Buffer.from(fileName));
    return { platform, channel: 'direct', architecture, format, version,
      distribution: 'github-release',
      downloadUrl: `${repository}/releases/download/${tag}/${fileName}`,
      fileName, bytes, sha256, source, store: null, sbom: null, provenance: null,
      build: { sourceManifestSha256: '2'.repeat(64), unsignedPayloadSha256: '3'.repeat(64) },
      nativeTrust: platform === 'macos'
        ? { signerIdentity: 'Developer ID Application: Test (ABCDE12345)', teamId: 'ABCDE12345' }
        : platform === 'windows' ? { publisher: 'Test', certificateSha256: '4'.repeat(64) }
          : { scheme: 'none' },
      assurances: platform === 'macos'
        ? { cleanInstallSmokePassed: true, developerIdSigned: true, gatekeeperAssessmentPassed: true,
          hardenedRuntime: true, notarizationAccepted: true, ticketStapled: true }
        : platform === 'windows' ? { authenticodeSigned: true, cleanInstallSmokePassed: true, timestamped: true }
          : { artifactIntegrityVerified: true, cleanInstallSmokePassed: true },
      updater: { enabled: false, mechanism: 'none', metadata: null } };
  });
  const manifest = { schemaVersion: RELEASE_EVIDENCE_SCHEMA_VERSION, product: { name: 'TiboTattle' },
    version, tag, commit, repository, artifacts };
  validateCanonicalManifest(manifest);
  const manifestPath = join(root, 'release-manifest.json');
  const writeManifest = async () => { const bytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
    await writeFile(manifestPath, bytes); return hash(bytes); };
  const approvedManifestSha256 = await writeManifest();
  return { root, manifest, manifestPath, writeManifest,
    options: { manifestPath, approvedManifestSha256, buildNumber: '2026091002' } };
}

test('the coordinated site uses the exact tagged catalog and ordinary releases keep it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coordinated-model-site-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args) => execFileSync('/usr/bin/git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const catalog = join(root, MODEL_CATALOG_CANONICAL_PATH);
  const publicMirror = join(root, MODEL_CATALOG_BROWSER_MIRROR_PATH);
  const sourceDirectory = join(root, 'packages/telemetry-contract/src');
  const publicDirectory = join(root, 'apps/web/public');
  const testDirectory = join(root, 'apps/web/test');
  const coordinatedTests = ['public-allowance-views.test.mjs', 'telemetry-shared-parity.test.mjs'];
  await Promise.all([mkdir(sourceDirectory, { recursive: true }), mkdir(publicDirectory, { recursive: true }),
    mkdir(testDirectory, { recursive: true }), mkdir(join(root, 'config')),
    mkdir(join(root, '.release-build/public-release-site'), { recursive: true })]);
  await Promise.all(coordinatedTests.map(name => writeFile(join(testDirectory, name), '// baseline fixture\n')));
  await writeFile(join(root, '.gitignore'), '.release-build/\n');
  const docs = join(publicDirectory, 'docs.html');
  await writeFile(docs, '<h1>Release guide</h1>\n');
  await writeFile(catalog, 'export const REVIEWED_MODEL_CATALOG = [];\n');
  await writeFile(publicMirror, await buildPublicModelCatalogMirror({ sourceDirectory }));
  run('init', '-q');
  run('config', 'user.name', 'Synthetic release');
  run('config', 'user.email', 'test@example.invalid');
  run('add', '.');
  run('commit', '-qm', 'Deployed edge');
  const baseCommit = run('rev-parse', 'HEAD');
  run('switch', '-qc', 'product-release');
  await writeFile(catalog, 'export const REVIEWED_MODEL_CATALOG = [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }];\n');
  const mirror = await buildPublicModelCatalogMirror({ sourceDirectory });
  await writeFile(publicMirror, mirror);
  run('commit', '-qam', 'Reviewed product model update');
  const productCommit = run('rev-parse', 'HEAD');
  run('tag', 'v0.1.20');
  run('switch', '--detach', '-q', baseCommit);
  const product = await publishedFixture(t, productCommit);
  const manifestText = await readFile(product.manifestPath, 'utf8');
  await writeFile(join(root, COORDINATED_PUBLIC_CATALOG_PATH), JSON.stringify({
    version: product.manifest.version, sourceCommit: productCommit,
    releaseManifestSha256: product.options.approvedManifestSha256,
  }) + '\n');
  await writeFile(publicMirror, mirror);
  assert.ok(mirror.includes('GPT-6.3 Astra'));
  await Promise.all(coordinatedTests.map(name => writeFile(join(testDirectory, name), '// updated fixture\n')));
  run('add', '.');
  run('commit', '-qm', 'Site advances the tagged public model vocabulary');
  assert.throws(() => inspectWebReleaseScope({ repositoryRoot: root, baseCommit }), /unsupported path/u);
  const scope = inspectWebReleaseScope({ repositoryRoot: root, baseCommit, coordinatedModelRelease: true });
  for (const name of coordinatedTests) {
    assert.ok(scope.changes.some(change => change.path === `apps/web/test/${name}`));
  }
  await writeFile(join(testDirectory, 'telemetry-shared-parity.test.mjs'), '// ordinary release fixture\n');
  run('commit', '-qam', 'Ordinary release cannot admit parity changes');
  assert.throws(() => inspectWebReleaseScope({ repositoryRoot: root, baseCommit: scope.sourceCommit }),
    /unsupported path: apps\/web\/test\/telemetry-shared-parity.test.mjs/u);
  run('switch', '--detach', '-q', scope.sourceCommit);
  await writeFile(join(testDirectory, 'unrelated.test.mjs'), '// unrelated test fixture\n');
  run('add', '.');
  run('commit', '-qm', 'Coordinated release cannot admit unrelated browser tests');
  assert.throws(() => inspectWebReleaseScope({ repositoryRoot: root, baseCommit, coordinatedModelRelease: true }),
    /unsupported path: apps\/web\/test\/unrelated.test.mjs/u);
  run('switch', '--detach', '-q', scope.sourceCommit);
  const release = await readPublishedElectronSiteRelease({
    ...product.options,
    verifyPublishedInstaller: async ({ expectedBytes, expectedSha256 }) =>
      ({ bytes: expectedBytes, sha256: expectedSha256 }),
  });
  const catalogFile = { path: 'model-catalog.generated.js', bytes: Buffer.byteLength(mirror), sha256: hash(mirror) };
  const electronRelease = Object.fromEntries(
    ['version', 'buildNumber', 'publishedInstallersVerified', 'verificationScope', 'downloads'].map(key => [key, release[key]]),
  );
  const site = { manifest: { electronRelease, files: [catalogFile], source: { files: [catalogFile] } } };
  const calls = [];
  const proofInput = { repositoryRoot: root, scope, site, releaseManifestText: manifestText,
    verifyPublishedManifest: async options => {
      calls.push(options);
      return { bytes: options.expectedBytes, sha256: options.expectedSha256 };
    } };
  const proof = await verifyWebReleaseCoordinatedModelCatalogProof(proofInput);
  assert.equal(proof.sourceCommit, productCommit);
  assert.equal(proof.sha256, hash(mirror));
  assert.deepEqual(calls, [{ installerUrl: 'https://github.com/adamallcock/tibotattle/releases/download/v0.1.20/release-manifest.json',
    expectedBytes: Buffer.byteLength(manifestText), expectedSha256: hash(manifestText) }]);
  await assert.rejects(verifyWebReleaseCoordinatedModelCatalogProof({
    ...proofInput, releaseManifestText: manifestText.trimEnd(),
  }), /pinned catalog or publication evidence/u);
  await assert.rejects(verifyWebReleaseCoordinatedModelCatalogProof({
    ...proofInput, site: { manifest: { ...site.manifest, electronRelease: { ...electronRelease, downloads: [] } } },
  }), /different product releases/u);
  await assert.rejects(verifyWebReleaseCoordinatedModelCatalogProof({
    ...proofInput, verifyPublishedManifest: async () => ({ bytes: 0, sha256: '0'.repeat(64) }),
  }), /public GitHub asset/u);
  const manifestPath = join(root, WEB_RELEASE_MANIFEST_PATH);
  const source = await createPublicReleaseSourceProvenance({
    repositoryRoot: root, sourceRoot: publicDirectory, sourceFiles: [publicMirror, docs],
  });
  const siteManifest = { schemaVersion: PUBLIC_RELEASE_MANIFEST_SCHEMA, electronRelease, source, files: [catalogFile] };
  await writeFile(manifestPath, JSON.stringify(siteManifest));
  const readPublicManifest = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, calls[0].installerUrl);
    assert.equal(options.method, 'GET');
    return new Response(manifestText);
  });
  const issued = await writeWebReleaseReceipt({ repositoryRoot: root, scope, coordinatedModelManifest: manifestText });
  assert.equal(issued.receipt.kind, 'coordinated-model-release');
  assert.deepEqual((await verifyWebReleaseReceipt({ repositoryRoot: root })).receipt, issued.receipt);
  assert.equal(readPublicManifest.mock.callCount(), 2);
  await writeFile(publicMirror, mirror + '// tampered\n');
  run('commit', '-qam', 'Tampered candidate fixture');
  const tampered = inspectWebReleaseScope({ repositoryRoot: root, baseCommit, coordinatedModelRelease: true });
  await assert.rejects(verifyWebReleaseCoordinatedModelCatalogProof({ ...proofInput, scope: tampered }), /differs from the tagged/u);
  run('switch', '--detach', '-q', scope.sourceCommit);
  await writeFile(docs, '<h1>Updated guide</h1>\n');
  run('commit', '-qam', 'Ordinary site copy');
  const retained = inspectWebReleaseScope({ repositoryRoot: root, baseCommit: scope.sourceCommit });
  const retainedSource = await createPublicReleaseSourceProvenance({
    repositoryRoot: root, sourceRoot: publicDirectory, sourceFiles: [publicMirror, docs],
  });
  await writeFile(manifestPath, JSON.stringify({
    ...siteManifest, source: retainedSource,
  }));
  const receipt = await writeWebReleaseReceipt({ repositoryRoot: root, scope: retained, replace: true });
  assert.equal(receipt.receipt.kind, 'web-only');
  await verifyWebReleaseReceipt({ repositoryRoot: root });
  assert.equal(readPublicManifest.mock.callCount(), 2);
  run('tag', '-f', 'v0.1.20', baseCommit);
  await assert.rejects(verifyWebReleaseReceipt({ repositoryRoot: root }), /release tag differs/u);
});

test('published release intake pins canonical evidence and verifies all four remote installer bytes', async t => {
  const f = await publishedFixture(t); const calls = [];
  const release = await readPublishedElectronSiteRelease({ ...f.options,
    verifyPublishedInstaller: async value => { calls.push(value); return { bytes: value.expectedBytes, sha256: value.expectedSha256 }; } });
  assert.deepEqual(release.downloads.map(item => item.target), ['darwin-arm64', 'darwin-x64', 'win32-x64', 'linux-x64']);
  assert.equal(calls.length, 4);
  assert.deepEqual(release.verificationScope, ['pinned-release-manifest', 'published-installer-bytes']);
  assert.equal(release.publishedInstallersVerified, true);
  await assert.rejects(readPublishedElectronSiteRelease({ ...f.options, approvedManifestSha256: '0'.repeat(64),
    verifyPublishedInstaller: async () => assert.fail('bad pin must fail first') }), /exact reviewed/u);
  f.manifest.artifacts[0].downloadUrl = 'https://example.net/other.AppImage';
  const changedDigest = await f.writeManifest();
  await assert.rejects(readPublishedElectronSiteRelease({ ...f.options, approvedManifestSha256: changedDigest,
    verifyPublishedInstaller: async () => assert.fail('foreign URL must fail first') }));
});

test('published release intake cannot qualify a preview or combine publication modes', async t => {
  const f = await publishedFixture(t);
  const release = await readPublishedElectronSiteRelease({ ...f.options, verifyPublishedInstaller: async value =>
    ({ bytes: value.expectedBytes, sha256: value.expectedSha256, published: false }) });
  assert.equal(release.publishedInstallersVerified, false);
  assert.deepEqual(release.verificationScope, ['pinned-release-manifest']);
  const social = join(f.root, 'social.png');
  await writeFile(social, await readFile(new URL('../apps/web/public/tibotattle-icon.png', import.meta.url)));
  const args = { output: join(f.root, 'output'), siteUrl: 'https://tibotattle.com/',
    releaseNotesUrl: 'https://github.com/adamallcock/tibotattle/releases/tag/v0.1.20',
    privacyUrl: 'https://tibotattle.com/privacy', securityUrl: 'https://tibotattle.com/docs',
    supportUrl: 'https://github.com/adamallcock/tibotattle/issues', socialImage: social,
    electronPublishedManifest: f.manifestPath, electronPublishedManifestSha256: f.options.approvedManifestSha256,
    electronPublishedBuildNumber: f.options.buildNumber };
  let calls = 0;
  await buildPublicReleaseSite(args, { verifyPublishedInstaller: async value => { calls++;
    return { bytes: value.expectedBytes, sha256: value.expectedSha256, published: false }; } });
  assert.equal(calls, 4);
  const manifest = JSON.parse(await readFile(join(args.output, 'release-site-manifest.json'), 'utf8'));
  assert.equal(manifest.electronRelease.publishedInstallersVerified, false);
  assert.deepEqual(manifest.electronRelease.verificationScope, ['pinned-release-manifest']);
  await assert.rejects(buildPublicReleaseSite({ ...args, electronPublicationPlan: f.manifestPath }), /excludes native installer inputs/u);
  const linkPath = join(f.root, 'release-link.json');
  await symlink(f.manifestPath, linkPath);
  await assert.rejects(readPublishedElectronSiteRelease({ ...f.options, manifestPath: linkPath,
    verifyPublishedInstaller: async () => assert.fail('symlink must fail before fetch') }), /exact reviewed/u);
});
test('Electron intake binds the reviewed identity and all target bytes before exposing exact downloads',async t=>{
  const f=await fixture(t), calls=[];const release=await readElectronSitePublication({...f.options,verifyPublishedInstaller:async value=>{calls.push(value);return {bytes:value.expectedBytes,sha256:value.expectedSha256};}});
  assert.equal(calls.length,4);assert.equal(release.downloads.length,4);
  for (const call of calls) assert.match(call.installerUrl,/^https:\/\/github.com\/adamallcock\/tibotattle\/releases\/download\/v0\.1\.20\/TiboTattle-/u);assert.match(release.downloads[1].url,/mac-x64.dmg$/u);
  await assert.rejects(readElectronSitePublication({...f.options,approvedPlanSha256:'0'.repeat(64)}),/exact reviewed/u);
  await writeFile(join(f.root,f.plan.targets[0].artifacts[0].localPath),'modified');
  await assert.rejects(readElectronSitePublication({...f.options,verifyPublishedInstaller:async()=>assert.fail('must not GET tampered artifact')}),/exact reviewed/u);
});
test('Electron intake refuses foreign feed and symlink artifacts before a download claim',async t=>{
  const f=await fixture(t);f.plan.targets[0].feedURL='https://other.tibotattle.com';await writeFile(f.planPath,JSON.stringify(f.plan));
  await assert.rejects(readElectronSitePublication({...f.options,approvedPlanSha256:identityDigest(f.plan)}),/exact reviewed/u);
  const g=await fixture(t);const path=join(g.root,g.plan.targets[0].artifacts[0].localPath);await rm(path);await symlink(g.planPath,path);
  await assert.rejects(readElectronSitePublication({...g.options,verifyPublishedInstaller:async()=>{}}),/exact reviewed/u);
});
test('actual public generator renders four targets and automatic native replacement, keeps aliases and updates docs without dashboard assets',async t=>{
  const f=await fixture(t);const social=join(f.root,'social.png');await writeFile(social,await readFile(new URL('../apps/web/public/tibotattle-icon.png',import.meta.url)));
  const output=join(f.root,'output'); // Root contains output, but output never contains any intake file.
  const args={output,siteUrl:'https://tibotattle.com/',releaseNotesUrl:'https://github.com/adamallcock/tibotattle/releases/tag/v0.1.20',privacyUrl:'https://tibotattle.com/privacy',securityUrl:'https://tibotattle.com/docs',supportUrl:'https://github.com/adamallcock/tibotattle/issues',socialImage:social,electronPublicationPlan:f.planPath,electronPublicationRoot:f.root,electronApprovedPlanSha256:f.options.approvedPlanSha256};
  let calls=0;await buildPublicReleaseSite(args,{verifyPublishedInstaller:async value=>{calls++;return {bytes:value.expectedBytes,sha256:value.expectedSha256,published:false};}});
  assert.equal(calls,4);const html=await readFile(join(output,'index.html'),'utf8');
  assert.equal((html.match(/data-electron-download=/gu)||[]).length,4);
  assert.doesNotMatch(html,/electron-handover|Updating an existing Mac installation|Download size| bytes<\/p>/u);
  assert.equal((html.match(/class="installer-checksum-copy electron-checksum-copy"/gu)||[]).length,4);
  assert.equal((html.match(/href="https:\/\/github.com\/adamallcock\/tibotattle\/releases\/download\/v0\.1\.20\//gu)||[]).length,4);
  assert.doesNotMatch(html,/href="https:\/\/updates\.tibotattle\.com\/electron/);
  assert.doesNotMatch(html,/native-app|Keep the old app|install native 0\.1\.18/u);
  assert.equal((html.match(/private desktop app for macOS, Windows and Linux/gu)||[]).length,3);
  assert.match(html,/<meta property="og:image:width" content="1024">/u);
  assert.match(html,/<meta property="og:image:height" content="1024">/u);
  assert.match(html,/<meta name="twitter:card" content="summary">/u);
  assert.match(html,/<meta property="og:image:alt" content="TiboTattle logo">/u);assert.doesNotMatch(html,/Your existing data and credentials are preserved/u);
  assert.doesNotMatch(html,/not available yet|src="\.\/app.js"/u);
  assert.equal((html.match(/brew install --cask adamallcock\/tap\/tibotattle/gu)||[]).length,2);
  for (const platform of ['windows','linux']) {
    const panel=html.match(new RegExp(`<section\\b[^>]*data-platform-panel="${platform}"[^>]*>[\\s\\S]*?<\\/section>`,'u'))[0];
    assert.doesNotMatch(panel,/homebrew-|brew install/u);
  }
  assert.equal(await readFile(join(output,'community.html'),'utf8'),html);
  const privacy=await readFile(join(output,'privacy.html'),'utf8');assert.match(privacy,/<body[^>]*data-i18n-root/u);assert.match(privacy,/<script type="module" src="\.\/localization\.js"><\/script>/u);assert.match(privacy,/data-i18n="community\.privacy\.sample"/u);
  const docs=await readFile(join(output,'docs.html'),'utf8');assert.match(docs,/<body[^>]*data-i18n-root/u);assert.match(docs,/<script type="module" src="\.\/localization\.js"><\/script>/u);assert.match(docs,/Electron downloads are available/u);assert.match(docs,/automatically transfers retained history and settings/u);assert.match(docs,/In native Mac version 0\.1\.18, choose Check for Updates to install the Electron app/u);assert.doesNotMatch(docs,/Signed releases use the Sparkle feed|local-first Mac app/);assert.doesNotMatch(docs,/macOS is the currently available lane/u);
  const manifest=JSON.parse(await readFile(join(output,'release-site-manifest.json'),'utf8'));assert.equal(manifest.electronRelease.downloads.length,4);assert.equal(manifest.electronRelease.publishedInstallersVerified,false);assert.doesNotMatch(JSON.stringify(manifest.electronRelease.verificationScope),/published-installer/u);assert.equal(manifest.installer,undefined);
  await assert.rejects(buildPublicReleaseSite({...args,installerUrl:'https://tibotattle.com/a.dmg'}),/excludes native/u);
});
test('verified Electron Mac panels retain the existing visible Homebrew actions and copy wiring', async t => {
  const f=await fixture(t);
  const release=await readElectronSitePublication({...f.options,verifyPublishedInstaller:async value=>({bytes:value.expectedBytes,sha256:value.expectedSha256})});
  const source=await readFile(new URL('../apps/web/public/community.html',import.meta.url),'utf8');
  for (const published of [true,false]) {
    const html=renderElectronSiteDownloads(source,{...release,publishedInstallersVerified:published});
    for (const prefix of ['','intel-']) {
      const opening=html.match(new RegExp(`<div\\b[^>]*id="${prefix}homebrew-install"[^>]*>`,'u'))[0];
      assert.equal(/\s+hidden(?=[\s>])/u.test(opening),!published);
      assert.match(html,new RegExp(`id="${prefix}homebrew-install-command"[^>]*>brew install --cask adamallcock/tap/tibotattle<\\/code>`,'u'));
      assert.match(html,new RegExp(`id="${prefix}homebrew-copy-button"[\\s\\S]*?aria-describedby="${prefix}homebrew-copy-status"`,'u'));
    }
  }
  assert.throws(()=>renderElectronSiteDownloads(source.replace('id="intel-homebrew-install"','id="missing-homebrew-install"'),release),/Missing exact Homebrew install action/u);
});
test('CLI accepts only explicit complete Electron intake flags',()=>{
  const args=parseArgs(['--electron-publication-plan','/plan.json','--electron-publication-root','/root','--electron-approved-plan-sha256','a'.repeat(64)]);
  assert.equal(args.electronPublicationPlan,'/plan.json');assert.equal(args.electronApprovedPlanSha256,'a'.repeat(64));
});

test('automatic replacement copy cannot be built against the legacy 0.1.19 release', async t => {
  const f = await fixture(t); f.plan.version = '0.1.19';
  await writeFile(f.planPath, JSON.stringify(f.plan));
  await assert.rejects(readElectronSitePublication({...f.options, approvedPlanSha256: identityDigest(f.plan), verifyPublishedInstaller: async () => assert.fail('legacy release must fail before any download')}), /exact reviewed/u);
});

test('Electron Privacy localization preserves all source content and uses only the existing local module', async () => {
  const source = await readFile(new URL('../apps/web/public/privacy.html', import.meta.url), 'utf8');
  const rendered = renderElectronSiteDocumentation(source);
  assert.match(rendered, /<body[^>]*data-i18n-root/u);
  assert.equal((rendered.match(/<script\b/gu) ?? []).length, 1);
  assert.match(rendered, /<script type="module" src="\.\/localization\.js"><\/script>/u);
  assert.equal(rendered.replace(' data-i18n-root', '').replace('<script type="module" src="./localization.js"></script>\n', ''), source,
    'privacy sections and content must not receive the Docs-specific rewrites');
  for (const key of ['sample', 'smallSample', 'publicationRules']) assert.ok(rendered.includes(`data-i18n="community.privacy.${key}"`));
  assert.equal(renderElectronSiteDocumentation('<body><p>Unrelated resource</p></body>'), '<body><p>Unrelated resource</p></body>');
});

async function electronSiteArgs(f, socialBytes) {
  const social = join(f.root, 'social.png');
  await writeFile(social, socialBytes);
  return { output: join(f.root, 'output'), siteUrl: 'https://tibotattle.com/',
    releaseNotesUrl: 'https://github.com/adamallcock/tibotattle/releases/tag/v0.1.20',
    privacyUrl: 'https://tibotattle.com/privacy', securityUrl: 'https://tibotattle.com/docs',
    supportUrl: 'https://github.com/adamallcock/tibotattle/issues', socialImage: social,
    electronPublicationPlan: f.planPath, electronPublicationRoot: f.root,
    electronApprovedPlanSha256: f.options.approvedPlanSha256 };
}

test('Electron mode keeps the large card for a rendered 1200x630 homepage preview', async t => {
  const f = await fixture(t);
  const args = await electronSiteArgs(f, grayscalePng(1200, 630));
  await buildPublicReleaseSite(args, { verifyPublishedInstaller: async value =>
    ({ bytes: value.expectedBytes, sha256: value.expectedSha256, published: false }) });
  const html = await readFile(join(args.output, 'index.html'), 'utf8');
  assert.match(html, /<meta name="twitter:card" content="summary_large_image">/u);
  assert.match(html, /<meta property="og:image:width" content="1200">/u);
  assert.match(html, /<meta property="og:image:height" content="630">/u);
  assert.doesNotMatch(html, /content="1024"|content="summary">/u);
  // The rendered card pictures this page, so it keeps the source-owned alt text.
  assert.match(html, new RegExp(`<meta property="og:image:alt" content="${SOURCE_SOCIAL_ALT}">`, 'u'));
  assert.doesNotMatch(html, /og:image:alt" content="TiboTattle logo"/u);
  assert.equal((html.match(/data-electron-download=/gu) || []).length, 4);
  assert.deepEqual(await readFile(join(args.output, 'social-preview.png')), grayscalePng(1200, 630));
  const manifest = JSON.parse(await readFile(join(args.output, 'release-site-manifest.json'), 'utf8'));
  assert.equal(manifest.site.socialPreview.width, 1200);
  assert.equal(manifest.site.socialPreview.height, 630);
});

test('Electron mode refuses any social image that is neither the brand icon nor a rendered card', async t => {
  const f = await fixture(t);
  const verifyPublishedInstaller = async value =>
    ({ bytes: value.expectedBytes, sha256: value.expectedSha256, published: false });
  for (const bytes of [grayscalePng(1200, 631), grayscalePng(1024, 1023), grayscalePng(1201, 630)]) {
    await assert.rejects(buildPublicReleaseSite(await electronSiteArgs(f, bytes), { verifyPublishedInstaller }),
      /Electron social preview must be the 1024x1024 brand icon or a rendered 1200x630 card/u);
  }
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 0x20), Buffer.from([0xff, 0xd9])]);
  await assert.rejects(buildPublicReleaseSite(await electronSiteArgs(f, jpeg), { verifyPublishedInstaller }),
    /Social preview must be a complete PNG file/u);
  // A square image that is not the reviewed icon still fails the byte pin.
  await assert.rejects(buildPublicReleaseSite(await electronSiteArgs(f, grayscalePng(1024, 1024)), { verifyPublishedInstaller }),
    /Electron social preview must match the reviewed public brand icon/u);
});
