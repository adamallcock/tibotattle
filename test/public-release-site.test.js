import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign as signBytes } from "node:crypto";
import { createServer } from "node:http";
import {
  lstat,
  copyFile,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { deflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";

import {
  buildPublicReleaseSite,
  verifyPublishedInstallerRemote,
} from "../scripts/build-public-release-site.js";
import {
  createReleaseChannelProvenance,
  STABLE_RELEASE_CHANNEL,
} from "../config/release-channels.js";
import {
  createMacOSSignedReplacementContract,
} from "../scripts/macos-release-core.js";
import { SPARKLE_VERSION } from "../scripts/macos-updater-core.js";
import {
  collectWebModuleGraph,
} from "../scripts/lib/runtime-closure.mjs";
import {
  PUBLIC_RELEASE_MANIFEST_SCHEMA,
  PUBLIC_RELEASE_SOURCE_PROVENANCE_SCHEMA,
} from "../scripts/public-release-provenance.js";
import {
  stableStringify,
} from "../scripts/release-evidence.js";
import {
  CATALOG_ANCHORED_PAYLOAD_DIGESTS,
  CATALOG_FEED_MANIFEST_SCHEMA,
  CATALOG_PUBLISHED_DIRECTORY,
  catalogFeedFiles,
  catalogPublishedFileName,
  createCatalogPromotionReceipt,
  readPublishedCatalog,
  verifyPublishedCatalog,
} from "../scripts/lib/catalog-published.mjs";
import {
  CATALOG_ENVELOPE_FORMAT,
  catalogSignedMessage,
  encodeBase64Url,
} from "../packages/telemetry-contract/src/catalog-manifest.js";
import { NODE_CATALOG_CRYPTO } from "../src/platform/catalog-manifest-crypto.js";
import { CATALOG_RELEASE_PAYLOADS as CATALOG_PAYLOADS } from "./helpers/catalog-release-fixtures.js";
import { verifyGeneratedCommunityAssetTree } from "../apps/worker/scripts/stage-production-assets.mjs";

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])));
  return Buffer.concat([length, typeBytes, data, checksum]);
}

function grayscalePng(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const scanlines = Buffer.alloc((width + 1) * height);
  const idat = deflateSync(scanlines);
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const SOCIAL_IMAGE = grayscalePng(1200, 630);
const PUBLIC_SOURCE = fileURLToPath(
  new URL("../apps/web/public/", import.meta.url),
);
const REPOSITORY_CATALOG_DIRECTORY = fileURLToPath(
  new URL(`../${CATALOG_PUBLISHED_DIRECTORY}`, import.meta.url),
);
// Fixture sites use the unsigned historical baseline so their exact file lists
// stay stable when the checkout gains signed envelopes.
const EMPTY_CATALOG_DIRECTORY = await realpath(await mkdtemp(join(tmpdir(), "usage-monitor-empty-catalog-")));
for (const version of [1, 2, 3]) {
  const name = catalogPublishedFileName(version, "payload");
  await copyFile(join(REPOSITORY_CATALOG_DIRECTORY, name), join(EMPTY_CATALOG_DIRECTORY, name));
}
after(() => rm(EMPTY_CATALOG_DIRECTORY, { recursive: true, force: true }));

function sourceHtml() {
  return [
    "<!doctype html>",
    '<meta name="usage-monitor-installer-url" content="">',
    '<meta name="usage-monitor-installer-version" content="">',
    '<meta name="usage-monitor-installer-sha256" content="">',
    '<meta name="usage-monitor-installer-bytes" content="">',
    '<meta name="usage-monitor-minimum-macos" content="">',
    '<meta name="usage-monitor-architectures" content="">',
    '<meta name="usage-monitor-intel-installer-url" content="">',
    '<meta name="usage-monitor-intel-installer-version" content="">',
    '<meta name="usage-monitor-intel-installer-sha256" content="">',
    '<meta name="usage-monitor-intel-installer-bytes" content="">',
    '<meta name="usage-monitor-intel-minimum-macos" content="">',
    '<meta name="usage-monitor-intel-architectures" content="">',
    '<meta name="usage-monitor-release-notes-url" content="">',
    '<meta name="usage-monitor-privacy-url" content="">',
    '<meta name="usage-monitor-security-url" content="">',
    '<meta name="usage-monitor-support-url" content="">',
    '<link rel="canonical" href="">',
    '<meta property="og:type" content="website">',
    '<meta property="og:url" content="">',
    '<meta property="og:image" content="">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:image" content="">',
    '<link rel="stylesheet" href="./styles.css">',
    '<script type="module" src="./community.js"></script>',
    '<img src="./tibotattle-icon.png" alt="">',
    "<title>Usage Monitor</title>",
    "",
  ].join("\n");
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "usage-monitor-release-site-")));
  const source = join(root, "source");
  await mkdir(source);
  // The site is built from the community entry. The dashboard entry is
  // written here too so the build is proven to withhold it, not merely to
  // ignore a file that never existed.
  await writeFile(join(source, "community.html"), sourceHtml());
  await writeFile(
    join(source, "community.js"),
    'import "./community-view.js";\nimport "./localization.js";\nconsole.log("safe");\n',
  );
  await writeFile(
    join(source, "community-view.js"),
    'import "./ui-format.js";\nexport const safeView = true;\n',
  );
  await writeFile(
    join(source, "ui-format.js"),
    "export const safeFormat = true;\n",
  );
  await writeFile(join(source, "localization.js"), "export const safeLocale = true;\n");
  await writeFile(join(source, "styles.css"), "body { color: green; }\n");
  await writeFile(join(source, "tibotattle-icon.png"), "reviewed public asset\n");
  await writeFile(
    join(source, "index.html"),
    "<!doctype html><title>dashboard</title>\n",
  );
  await writeFile(join(source, "app.js"), "console.log('dashboard');\n");
  await writeFile(join(source, "navigation.js"), "export const nav = 1;\n");
  for (const basename of [
    "telemetry-envelope.js",
    "telemetry-shared.generated.js",
  ]) {
    await writeFile(
      join(source, basename),
      await readFile(join(PUBLIC_SOURCE, basename)),
    );
  }
  const installerPath = join(root, "TiboTattle-1.2.3-macOS-arm64.dmg");
  const installerBytes = Buffer.from("deterministic signed release evidence fixture");
  await writeFile(installerPath, installerBytes);
  const installerReleaseManifest = `${installerPath}.release.json`;
  const releaseManifest = {
    schemaVersion: "usage-monitor-macos-release-v0.2",
    application: {
      bundleIdentifier: "com.usagemonitor.local",
      bundleVersion: "1",
      shortVersion: "1.2.3",
    },
    artifact: {
      bytes: installerBytes.length,
      fileName: "TiboTattle-1.2.3-macOS-arm64.dmg",
      sha256: createHash("sha256").update(installerBytes).digest("hex"),
    },
    source: {
      repository: "https://github.com/adamallcock/tibotattle",
      commit: "a".repeat(40),
      tag: "v1.2.3",
    },
    assurances: {
      appNotarizationAccepted: true,
      appTicketStapled: true,
      candidateReproducedFromCheckedOutSource: true,
      cleanProfileSmokePassed: true,
      developerIDHardenedRuntime: true,
      dmgGatekeeperAssessmentPassed: true,
      dmgNotarizationAccepted: true,
      dmgTicketStapled: true,
    },
    channel: createReleaseChannelProvenance(STABLE_RELEASE_CHANNEL, {
      publicEdKeySha256: "b".repeat(64),
    }),
    updater: {
      appcastURL: "https://updates.tibotattle.com/appcast.xml",
      automaticChecks: true,
      automaticUpdateOptInAvailable: true,
      automaticUpdatesEnabledByDefault: true,
      afterUserOptIn: {
        automaticDownload: true,
        installOnQuit: true,
      },
      enabled: true,
      frameworkVersion: SPARKLE_VERSION,
      publicEdKeySha256: "b".repeat(64),
      requiresSignedFeed: true,
    },
    replacement: createMacOSSignedReplacementContract(),
  };
  await writeFile(
    installerReleaseManifest,
    `${JSON.stringify(releaseManifest)}\n`,
  );
  const socialImage = join(root, "release-preview.png");
  await writeFile(socialImage, SOCIAL_IMAGE);
  return {
    root,
    source,
    output: join(root, "release"),
    installerPath,
    installerBytes,
    installerSha256: createHash("sha256").update(installerBytes).digest("hex"),
    installerReleaseManifest,
    releaseManifest,
    socialImage,
  };
}

function releaseArgs(value, overrides = {}) {
  return {
    source: value.source,
    output: value.output,
    siteUrl: "https://usagemonitor.app/",
    installerPath: value.installerPath,
    installerReleaseManifest: value.installerReleaseManifest,
    installerUrl:
      "https://downloads.usagemonitor.app/releases/TiboTattle-1.2.3-macOS-arm64.dmg",
    installerVersion: "1.2.3",
    installerSha256: value.installerSha256,
    minimumMacos: "13.0",
    architectures: "arm64",
    releaseNotesUrl: "https://usagemonitor.app/releases/1.2.3",
    privacyUrl: "https://usagemonitor.app/privacy",
    securityUrl: "https://usagemonitor.app/security",
    supportUrl: "https://usagemonitor.app/support",
    socialImage: value.socialImage,
    replace: false,
    ...overrides,
  };
}

async function writeCrossPlatformReleaseManifest(value, overrides = {}) {
  const artifactName = basename(value.installerPath);
  const artifactSha256 = value.installerSha256;
  const release = {
    version: "1.2.3",
    tag: "v1.2.3",
    commit: "a".repeat(40),
    repository: "https://github.com/adamallcock/tibotattle",
  };
  const source = { ...release };
  const sbomName = `${artifactName}.spdx.json`;
  const sbomAttestationName = `${artifactName}.sbom.sigstore.json`;
  const provenanceName = `${artifactName}.sigstore.json`;
  const sigstoreBundle = JSON.stringify({
    mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
    verificationMaterial: { tlogEntries: [{ logIndex: "1" }] },
    dsseEnvelope: {
      payload: "cGF5bG9hZA==",
      payloadType: "application/vnd.in-toto+json",
      signatures: [{ sig: "c2ln" }],
    },
  });
  const metadata = [
    [sbomName, JSON.stringify({
      spdxVersion: "SPDX-2.3",
      dataLicense: "CC0-1.0",
      SPDXID: "SPDXRef-DOCUMENT",
      name: artifactName,
      documentNamespace: `https://spdx.dev/${artifactName}`,
      creationInfo: { created: "2026-08-18T00:00:00Z", creators: ["Tool: test"] },
      packages: [],
    })],
    [sbomAttestationName, sigstoreBundle],
    [provenanceName, sigstoreBundle],
  ];
  const metadataDigests = new Map();
  for (const [name, contents] of metadata) {
    const path = join(value.root, name);
    await writeFile(path, contents, "utf8");
    const bytes = Buffer.byteLength(contents);
    metadataDigests.set(name, {
      bytes,
      sha256: createHash("sha256").update(contents).digest("hex"),
    });
  }
  function attestation(name, predicateType) {
    const digest = metadataDigests.get(name);
    return {
      format: "sigstore-bundle",
      mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
      predicateType,
      builderId: "https://github.com/actions/runner",
      fileName: name,
      bytes: digest.bytes,
      sha256: digest.sha256,
      subjectSha256: artifactSha256,
      verificationStatus: "unverified",
      source,
      signerRepository: "adamallcock/tibotattle",
      signerWorkflow: "adamallcock/tibotattle/.github/workflows/release.yml",
      signerDigest: "b".repeat(40),
      runUrl: "https://github.com/adamallcock/tibotattle/actions/runs/123456",
      verificationInputs: {
        command: "gh attestation verify --bundle",
        bundleRequired: true,
        denySelfHostedRunners: true,
      },
    };
  }
  const target = {
    platform: "macos",
    channel: "direct",
    architecture: "arm64",
    format: "dmg",
    version: release.version,
    fileName: artifactName,
    bytes: value.installerBytes.length,
    sha256: artifactSha256,
    source,
    downloadUrl:
      "https://downloads.usagemonitor.app/releases/TiboTattle-1.2.3-macOS-arm64.dmg",
    distribution: "direct-download",
    store: null,
    nativeTrust: {
      signerIdentity: "Developer ID Application: TiboTattle (ABCDE12345)",
      teamId: "ABCDE12345",
    },
    assurances: {
      cleanInstallSmokePassed: true,
      developerIdSigned: true,
      hardenedRuntime: true,
      notarizationAccepted: true,
      ticketStapled: true,
      gatekeeperAssessmentPassed: true,
    },
    build: {
      sourceManifestSha256: "c".repeat(64),
      unsignedPayloadSha256: "d".repeat(64),
    },
    sbom: {
      format: "spdx-json",
      fileName: sbomName,
      ...metadataDigests.get(sbomName),
      subjectSha256: artifactSha256,
      source,
      attestation: attestation(
        sbomAttestationName,
        "https://spdx.dev/Document/v2.3",
      ),
    },
    provenance: attestation(provenanceName, "https://slsa.dev/provenance/v1"),
    updater: { enabled: false, mechanism: "none", metadata: null },
    ...overrides,
  };
  const manifest = {
    schemaVersion: "usage-monitor-release-evidence-v1",
    product: { name: "TiboTattle" },
    ...release,
    artifacts: [target],
  };
  const path = join(value.root, "release-manifest.json");
  await writeFile(path, `${stableStringify(manifest)}\n`, "utf8");
  return { path, manifest };
}

function buildFixtureSite(args, overrides = {}) {
  return buildPublicReleaseSite(args, {
    catalogPublishedDirectory: EMPTY_CATALOG_DIRECTORY,
    validateInstallerArtifact: async (_path, options) => ({
      architecture: options.architecture ?? "arm64",
      minimumMacos: options.architecture === "x64" ? "14.0" : "13.0",
      source: { commit: "a".repeat(40), tag: "v1.2.3" },
      developerIdAuthority: "Developer ID Application: TiboTattle (ABCDE12345)",
      teamIdentifier: "ABCDE12345",
    }),
    verifyPublishedInstaller: async ({
      installerUrl,
      expectedBytes,
      expectedSha256,
    }) => ({
      bytes: expectedBytes,
      finalUrl: installerUrl,
      sha256: expectedSha256,
    }),
    ...overrides,
  });
}

async function dualArchitectureFixture() {
  const value = await fixture();
  const evidence = await writeCrossPlatformReleaseManifest(value);
  const intelBytes = Buffer.from("separate Intel signed artifact fixture");
  const intelName = "TiboTattle-1.2.3-macOS-x64.dmg";
  const intelPath = join(value.root, intelName);
  await writeFile(intelPath, intelBytes);
  const intel = {
    ...structuredClone(evidence.manifest.artifacts[0]),
    architecture: "x64", fileName: intelName,
    bytes: intelBytes.length,
    sha256: createHash("sha256").update(intelBytes).digest("hex"),
    downloadUrl: `https://downloads.usagemonitor.app/releases/${intelName}`,
    sbom: null, provenance: null,
  };
  evidence.manifest.artifacts.push(intel);
  await writeFile(evidence.path, `${stableStringify(evidence.manifest)}\n`);
  return {
    ...value, evidence, intel,
    args: releaseArgs(value, {
      installerReleaseManifest: evidence.path,
      intelInstallerPath: intelPath,
      intelInstallerUrl: intel.downloadUrl,
      intelMinimumMacos: "14.0",
    }),
  };
}

test("dual-architecture site binds separate downloads to the same release and verifies both artifacts", async (t) => {
  const value = await dualArchitectureFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const verified = [];
  const result = await buildFixtureSite(value.args, {
    verifyPublishedInstaller: async (input) => { verified.push(input); },
  });
  assert.equal(verified.length, 2);
  assert.equal(result.installer.sha256, value.installerSha256);
  assert.equal(result.intelInstaller.sha256, value.intel.sha256);
  assert.equal(result.intelInstaller.url, value.intel.downloadUrl);
  assert.equal(result.intelInstaller.version, result.installer.version);
  assert.deepEqual(result.intelInstaller.architectures, ["x64"]);
  assert.equal(result.intelInstaller.minimumMacos, "14.0");
  assert.equal(result.intelInstaller.artifactAndNativeTrustVerified, true);
  assert.deepEqual(result.intelInstaller.releaseEvidence.evidenceDeclared, {
    sbom: false, provenance: false, sbomAttestation: false,
  });
  for (const route of ["index.html", "community.html", "404.html"]) {
    const html = await readFile(join(value.output, route), "utf8");
    assert.match(html, /name="usage-monitor-intel-architectures" content="x64"/u);
    assert.ok(html.includes(`name="usage-monitor-intel-installer-sha256" content="${value.intel.sha256}"`));
    assert.ok(html.includes(`name="usage-monitor-installer-sha256" content="${value.installerSha256}"`));
  }
  const manifest = JSON.parse(await readFile(join(value.output, "release-site-manifest.json"), "utf8"));
  assert.deepEqual(manifest.intelInstaller, result.intelInstaller);
  assert.equal(Object.hasOwn(manifest.intelInstaller, "path"), false);
});

test("Intel availability refuses incomplete, cross-routed, untrusted, and mismatched evidence", async (t) => {
  const value = await dualArchitectureFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  for (const overrides of [
    { intelInstallerPath: null },
    { intelInstallerUrl: value.args.installerUrl },
    { intelMinimumMacos: "13.0" },
    { intelInstallerPath: value.installerPath },
    { installerReleaseManifest: value.installerReleaseManifest },
  ]) {
    await assert.rejects(buildFixtureSite({ ...value.args, ...overrides }));
  }
  for (const invalid of [
    { architecture: "arm64" },
    { source: { commit: "f".repeat(40), tag: "v1.2.3" } },
    { source: { commit: "a".repeat(40), tag: "v1.2.4" } },
    { minimumMacos: "15.0" },
    { developerIdAuthority: "Developer ID Application: Other (ABCDE12345)" },
  ]) {
    await assert.rejects(buildFixtureSite(value.args, {
      validateInstallerArtifact: async (_path, options) => ({
        architecture: options.architecture, minimumMacos: options.architecture === "x64" ? "14.0" : "13.0",
        source: { commit: "a".repeat(40), tag: "v1.2.3" },
        developerIdAuthority: "Developer ID Application: TiboTattle (ABCDE12345)",
        teamIdentifier: "ABCDE12345",
        ...(options.architecture === "x64" ? invalid : {}),
      }),
    }), /does not match/u);
  }
  await assert.rejects(buildFixtureSite(value.args, {
    verifyPublishedInstaller: async ({ installerUrl }) => {
      if (installerUrl === value.intel.downloadUrl) throw new Error("Intel public bytes unavailable");
    },
  }), /Intel public bytes unavailable/u);
  const untrusted = structuredClone(value.evidence.manifest);
  untrusted.artifacts[1].assurances.notarizationAccepted = false;
  await writeFile(value.evidence.path, `${stableStringify(untrusted)}\n`);
  await assert.rejects(buildFixtureSite(value.args));
});

async function serveReleaseOutput(output) {
  const routeFiles = new Map([
    ["/", "index.html"],
    ["/community", "community.html"],
    ["/community/", "community.html"],
    ["/privacy", "privacy.html"],
    ["/privacy/", "privacy.html"],
    ["/docs", "docs.html"],
    ["/docs/", "docs.html"],
  ]);
  const server = createServer(async (request, response) => {
    if (request.method !== "GET") {
      response.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      response.end("method_not_allowed");
      return;
    }
    const pathname = new URL(
      request.url ?? "/",
      "http://release-site.test",
    ).pathname;
    const knownRoute = routeFiles.has(pathname);
    const filename = routeFiles.get(pathname) ?? "404.html";
    try {
      const body = await readFile(join(output, filename));
      response.writeHead(knownRoute ? 200 : 404, {
        "content-type": "text/html; charset=utf-8",
      });
      response.end(body);
    } catch {
      response.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      response.end("release_route_missing");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}

function assertPublicEntryClaimBoundary(html, label = "public entry") {
  // The hero carries the live fitted allowance estimate. Its compact daily
  // activity disclosure sits before the supporting feature strip.
  assert.match(html, /id="community-allowance-figure"/u, label);
  assert.match(html, /id="community-method-summary"/u, label);
  assert.match(html, /delayed, aggregate activity/u, label);
  // The retired sealed-snapshot presentation must not resurface on the
  // published site: daily revisions are the only public activity surface.
  assert.doesNotMatch(html, /snapshot/iu, label);
  assert.doesNotMatch(
    html,
    /best guess|privacy[- ]reviewed|privacy and quality checks|privacy-safe community/u,
    label,
  );
  for (const forbidden of [
    'id="community-estimate-hero"',
    'id="community-estimate-panel-state"',
    'id="community-estimate-result"',
  ]) {
    assert.equal(html.includes(forbidden), false, `${label}: ${forbidden}`);
  }
}

function assertPublishedPlatformSelectorContract(html) {
  const panelStarts = Object.fromEntries(
    ["macos", "macos-intel", "windows", "linux"].map((platform) => {
      const marker = `id="platform-panel-${platform}"`;
      const index = html.indexOf(marker);
      assert.notEqual(index, -1, `published index includes the ${platform} panel`);
      return [platform, index];
    }),
  );
  assert.ok(panelStarts.macos < panelStarts["macos-intel"], "Apple silicon panel precedes Intel");
  assert.ok(panelStarts["macos-intel"] < panelStarts.windows, "macOS Intel panel precedes Windows");
  assert.ok(panelStarts.windows < panelStarts.linux, "Windows panel precedes Linux");
  const panelsEnd = html.indexOf('<a class="community-inline"', panelStarts.linux);
  assert.notEqual(panelsEnd, -1, "platform panels end before the community link");

  const panels = {
    macos: html.slice(panelStarts.macos, panelStarts["macos-intel"]),
    "macos-intel": html.slice(panelStarts["macos-intel"], panelStarts.windows),
    windows: html.slice(panelStarts.windows, panelStarts.linux),
    linux: html.slice(panelStarts.linux, panelsEnd),
  };

  assert.match(html, /id="platform-selector"[^>]*role="tablist"/u);
  for (const platform of ["macos", "macos-intel", "windows", "linux"]) {
    assert.match(
      html,
      new RegExp(
        `id="platform-tab-${platform}"[\\s\\S]*?role="tab"[\\s\\S]*?aria-controls="platform-panel-${platform}"`,
        "u",
      ),
    );
    assert.match(
      panels[platform],
      new RegExp(
        `role="tabpanel"[\\s\\S]*?aria-labelledby="platform-tab-${platform}"`,
        "u",
      ),
    );
  }

  for (const macOnlyId of [
    "installer-link",
    "installer-unavailable-action",
    "homebrew-install",
    "installer-details",
    "installer-sha256-copy",
    "download-assurance",
  ]) {
    assert.equal(
      html.split(`id="${macOnlyId}"`).length - 1,
      1,
      `${macOnlyId} is unique in the published index`,
    );
    assert.ok(
      panels.macos.includes(`id="${macOnlyId}"`),
      `${macOnlyId} belongs only to the macOS panel`,
    );
  }
  assert.match(panels.macos, /Download for macOS/u);
  assert.match(panels.macos, /brew install --cask adamallcock\/tap\/tibotattle/u);
  assert.match(panels.macos, /Developer ID signed and Apple notarized\./u);

  for (const [platform, displayName, issue] of [
    ["macos-intel", "macOS Intel", 93],
    ["windows", "Windows", 3],
    ["linux", "Linux", 4],
  ]) {
    const panel = platform === "macos-intel"
      ? panels[platform].slice(panels[platform].indexOf('id="intel-installer-unavailable"'))
      : panels[platform];
    assert.match(panel, /Not yet available/u);
    assert.match(
      panel,
      new RegExp(`TiboTattle for ${displayName} is not available yet\\.`, "u"),
    );
    assert.match(
      panel,
      new RegExp(
        `Follow the ${displayName} support work for progress\\. A download will appear only after the ${displayName} release passes its platform and release checks\\.`,
        "u",
      ),
    );
    assert.match(
      panel,
      new RegExp(
        `href="https://github\\.com/adamallcock/tibotattle/issues/${issue}"`,
        "u",
      ),
    );
    assert.equal(
      panel.match(/<a\b/gu)?.length ?? 0,
      1,
      `${displayName} exposes only its roadmap issue link`,
    );
    assert.doesNotMatch(panel, /<button\b/iu);
    assert.doesNotMatch(panel, /Download for|brew install|SHA-256|Developer ID|notarized|\.dmg\b/iu);
    assert.doesNotMatch(
      panel,
      /\b(?:winget|choco(?:latey)?|scoop|powershell|appimage|flatpak|snap|apt(?:-get)?|dnf|yum|pacman)\b|\.(?:exe|msi|msix|deb|rpm)\b/iu,
    );
  }
}

test("release-site build verifies artifacts and materializes complete public metadata", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const validatedArtifacts = [];
  const verifiedPublishedInstallers = [];
  const result = await buildPublicReleaseSite(releaseArgs(value), {
    catalogPublishedDirectory: EMPTY_CATALOG_DIRECTORY,
    validateInstallerArtifact: async (...args) => validatedArtifacts.push(args),
    verifyPublishedInstaller: async (evidence) => {
      verifiedPublishedInstallers.push(evidence);
      return {
        bytes: evidence.expectedBytes,
        finalUrl: evidence.installerUrl,
        sha256: evidence.expectedSha256,
      };
    },
  });

  assert.equal(result.fileCount, 13);
  assert.deepEqual(validatedArtifacts, [[
    value.installerPath,
    {
      allowLegacyUnsealedSource: false,
      architecture: "arm64",
      channel: STABLE_RELEASE_CHANNEL,
      production: true,
    },
  ]]);
  assert.deepEqual(verifiedPublishedInstallers, [{
    expectedBytes: value.installerBytes.length,
    expectedSha256: value.installerSha256,
    installerUrl:
      "https://downloads.usagemonitor.app/releases/TiboTattle-1.2.3-macOS-arm64.dmg",
  }]);
  assert.equal(result.installer.bytes, value.installerBytes.length);
  assert.equal(result.installer.verifiedSignedReleaseEvidence, true);
  assert.equal(Object.hasOwn(result.installer, "verifiedFromLocalArtifact"), false);
  assert.deepEqual(result.installer.architectures, ["arm64"]);
  assert.equal(result.site.socialPreview.width, 1200);
  assert.equal(result.site.socialPreview.height, 630);

  const html = await readFile(join(value.output, "index.html"), "utf8");
  assert.match(
    html,
    /content="https:\/\/downloads\.usagemonitor\.app\/releases\/TiboTattle-1\.2\.3-macOS-arm64\.dmg"/u,
  );
  assert.match(html, /usage-monitor-installer-version" content="1\.2\.3"/u);
  assert.match(
    html,
    new RegExp(
      `usage-monitor-installer-sha256" content="${value.installerSha256}"`,
      "u",
    ),
  );
  assert.match(
    html,
    new RegExp(
      `usage-monitor-installer-bytes" content="${value.installerBytes.length}"`,
      "u",
    ),
  );
  assert.match(html, /usage-monitor-minimum-macos" content="13\.0"/u);
  assert.match(
    html,
    /usage-monitor-architectures" content="arm64"/u,
  );
  assert.match(
    html,
    /<link rel="canonical" href="https:\/\/usagemonitor\.app\/">/u,
  );
  assert.match(
    html,
    /property="og:url" content="https:\/\/usagemonitor\.app\/"/u,
  );
  assert.match(
    html,
    /property="og:image" content="https:\/\/usagemonitor\.app\/social-preview\.png"/u,
  );
  assert.match(
    html,
    /name="twitter:image" content="https:\/\/usagemonitor\.app\/social-preview\.png"/u,
  );
  assert.equal(
    await readFile(join(value.output, "robots.txt"), "utf8"),
    "User-agent: *\nAllow: /\nSitemap: https://usagemonitor.app/sitemap.xml\n",
  );
  assert.equal(
    await readFile(join(value.output, "sitemap.xml"), "utf8"),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      "  <url><loc>https://usagemonitor.app/</loc></url>",
      "</urlset>",
      "",
    ].join("\n"),
  );
  assert.deepEqual(
    await readFile(join(value.output, "social-preview.png")),
    SOCIAL_IMAGE,
  );

  const manifestText = await readFile(
    join(value.output, "release-site-manifest.json"),
    "utf8",
  );
  const manifest = JSON.parse(manifestText);
  assert.equal(
    manifest.schemaVersion,
    PUBLIC_RELEASE_MANIFEST_SCHEMA,
  );
  assert.equal(
    manifest.source.schemaVersion,
    PUBLIC_RELEASE_SOURCE_PROVENANCE_SCHEMA,
  );
  assert.equal(manifest.source.repositoryCommit, null);
  assert.equal(manifest.source.root, null);
  assert.equal(
    manifest.source.files.some(({ path }) => path === "community.html"),
    true,
  );
  assert.equal(
    manifest.source.files.some(({ path }) => path === "community.js"),
    true,
  );
  assert.match(manifest.source.sha256, /^[a-f0-9]{64}$/u);
  assert.doesNotMatch(manifestText, /a{40}/u);
  assert.deepEqual(result.source, manifest.source);
  assert.equal(manifest.installer.minimumMacos, "13.0");
  assert.equal(manifest.site.robots.policy, "allow_all");
  assert.deepEqual(manifest.site.sitemap, {
    path: "sitemap.xml",
    canonicalUrls: ["https://usagemonitor.app/"],
  });
  assert.deepEqual(
    manifest.files.map(({ path }) => path),
    [
      "404.html",
      "community-view.js",
      "community.html",
      "community.js",
      "index.html",
      "localization.js",
      "robots.txt",
      "sitemap.xml",
      "social-preview.png",
      "styles.css",
      "tibotattle-icon.png",
      "ui-format.js",
    ],
  );
  assert.equal(Object.hasOwn(manifest.installer, "path"), false);
  assert.equal(
    manifest.installer.releaseEvidence.schemaVersion,
    "usage-monitor-macos-release-v0.2",
  );
  assert.doesNotMatch(manifestText, /release-preview\.png/u);
});

test("release-site build accepts the canonical cross-platform macOS evidence entry", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const evidence = await writeCrossPlatformReleaseManifest(value);
  const validations = [];
  const result = await buildFixtureSite(
    releaseArgs(value, { installerReleaseManifest: evidence.path }),
    {
      validateInstallerArtifact: async (...args) => {
        validations.push(args);
        return {
          developerIdAuthority: "Developer ID Application: TiboTattle (ABCDE12345)",
          teamIdentifier: "ABCDE12345",
        };
      },
    },
  );

  assert.equal(result.installer.bytes, value.installerBytes.length);
  assert.deepEqual(validations, [[
    value.installerPath,
    { architecture: "arm64", expectedShortVersion: "1.2.3", production: true },
  ]]);
  assert.equal(result.installer.artifactAndNativeTrustVerified, true);
  assert.equal(Object.hasOwn(result.installer, "verifiedSignedReleaseEvidence"), false);
  assert.deepEqual(result.installer.releaseEvidence.verificationScope, [
    "artifact-bytes",
    "native-platform-trust",
  ]);
  assert.deepEqual(result.installer.releaseEvidence.evidenceDeclared, {
    sbom: true,
    provenance: true,
    sbomAttestation: true,
  });
  assert.equal(
    result.installer.releaseEvidence.attestationVerificationPerformedBySiteBuild,
    false,
  );
  const siteManifestPath = join(value.output, "release-site-manifest.json");
  const siteManifestText = await readFile(siteManifestPath, "utf8");
  assert.doesNotMatch(siteManifestText, /signerWorkflow|private|release-manifest\.json/u);
  assert.doesNotMatch(siteManifestText, new RegExp(value.root.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
});

test("release-site v1 output preserves nullable evidence presence", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const evidence = await writeCrossPlatformReleaseManifest(value, {
    sbom: null,
    provenance: null,
  });
  const result = await buildFixtureSite(
    releaseArgs(value, { installerReleaseManifest: evidence.path }),
  );
  assert.deepEqual(result.installer.releaseEvidence.evidenceDeclared, {
    sbom: false,
    provenance: false,
    sbomAttestation: false,
  });
});

test("release-site build rejects ambiguous, mismatched, or tampered cross-platform entries", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));

  const evidence = await writeCrossPlatformReleaseManifest(value);
  const base = releaseArgs(value, { installerReleaseManifest: evidence.path });

  const wrongUrl = structuredClone(evidence.manifest);
  wrongUrl.artifacts[0].downloadUrl =
    "https://downloads.usagemonitor.app/releases/other.dmg";
  await writeFile(evidence.path, `${stableStringify(wrongUrl)}\n`, "utf8");
  await assert.rejects(
    buildFixtureSite(base),
    /canonical cross-platform release artifact|DOWNLOAD_URL_MISMATCH/u,
  );

  const tampered = structuredClone(evidence.manifest);
  tampered.artifacts[0].sha256 = "0".repeat(64);
  await writeFile(evidence.path, `${stableStringify(tampered)}\n`, "utf8");
  await assert.rejects(
    buildFixtureSite(base),
    /does not match the cross-platform release manifest|HASH_MISMATCH|subjectSha256/u,
  );

  const missingTrust = structuredClone(evidence.manifest);
  missingTrust.artifacts[0].assurances.notarizationAccepted = false;
  await writeFile(evidence.path, `${stableStringify(missingTrust)}\n`, "utf8");
  await assert.rejects(
    buildFixtureSite(base),
    /assurances|notarizationAccepted/u,
  );

  const signerMismatch = structuredClone(evidence.manifest);
  signerMismatch.artifacts[0].assurances.notarizationAccepted = true;
  await writeFile(evidence.path, `${stableStringify(signerMismatch)}\n`, "utf8");
  await assert.rejects(
    buildFixtureSite(base, {
      validateInstallerArtifact: async () => ({
        developerIdAuthority: "Developer ID Application: A Different App (ABCDE12345)",
        teamIdentifier: "ABCDE12345",
      }),
    }),
    /native validation does not match the cross-platform release signer/u,
  );

  const ambiguous = structuredClone(evidence.manifest);
  ambiguous.artifacts.push(structuredClone(ambiguous.artifacts[0]));
  await writeFile(evidence.path, `${stableStringify(ambiguous)}\n`, "utf8");
  await assert.rejects(
    buildFixtureSite(base),
    /duplicate artifact|exactly one macOS direct arm64 DMG/u,
  );
});

test("release-site build rejects a source mutation after provenance capture", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  await assert.rejects(
    buildFixtureSite(releaseArgs(value), {
      validateInstallerArtifact: async () => {
        await writeFile(
          join(value.source, "community.js"),
          'export const changedAfterCapture = true;\n',
        );
      },
    }),
    /source changed after provenance capture/u,
  );
  await assert.rejects(
    readFile(join(value.output, "release-site-manifest.json")),
    { code: "ENOENT" },
  );
});

test("no-installer release-site build succeeds without installer claims and disables the CTA", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const {
    installerPath,
    installerReleaseManifest,
    installerUrl,
    installerVersion,
    installerSha256,
    minimumMacos,
    architectures,
    ...noInstallerArgs
  } = releaseArgs(value);
  noInstallerArgs.source = PUBLIC_SOURCE;
  void installerPath;
  void installerReleaseManifest;
  void installerUrl;
  void installerVersion;
  void installerSha256;
  void minimumMacos;
  void architectures;

  const result = await buildFixtureSite(noInstallerArgs);
  assert.equal(result.installer, null);
  const html = await readFile(join(value.output, "index.html"), "utf8");
  assertPublicEntryClaimBoundary(html);
  assert.match(html, /Public download coming soon\./u);
  assert.match(html, /id="installer-link"[^>]*hidden/u);
  assert.match(html, /id="installer-unavailable-action"[^>]*disabled/u);
  assert.match(html, /id="installer-unavailable"/u);
  assert.doesNotMatch(html, /id="installer-link"[^>]*href=/u);
  assert.doesNotMatch(html, /TiboTattle-[^"']+\.dmg/u);
  assert.doesNotMatch(html, /usage-monitor-installer-/u);
  const manifest = JSON.parse(
    await readFile(join(value.output, "release-site-manifest.json"), "utf8"),
  );
  assert.equal(Object.hasOwn(manifest, "installer"), false);
  assert.doesNotMatch(
    JSON.stringify(manifest),
    /verified(?:FromLocalArtifact|SignedReleaseEvidence)/u,
  );
});

test("public static routes keep root, community, docs, privacy, and fallback out of the loopback dashboard", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const noInstallerArgs = {
    ...releaseArgs(value),
    source: PUBLIC_SOURCE,
  };
  for (const key of [
    "installerPath",
    "installerReleaseManifest",
    "installerUrl",
    "installerVersion",
    "installerSha256",
    "minimumMacos",
    "architectures",
  ]) {
    delete noInstallerArgs[key];
  }
  await buildFixtureSite(noInstallerArgs);
  const routeServer = await serveReleaseOutput(value.output);
  t.after(() => routeServer.close());

  const responses = new Map();
  for (const [route, expectedStatus] of [
    ["/", 200],
    ["/community", 200],
    ["/privacy", 200],
    ["/docs", 200],
    ["/unknown/fallback", 404],
  ]) {
    const response = await fetch(`${routeServer.baseUrl}${route}`);
    assert.equal(response.status, expectedStatus, route);
    responses.set(route, await response.text());
  }

  const root = responses.get("/");
  const community = responses.get("/community");
  const privacy = responses.get("/privacy");
  const docs = responses.get("/docs");
  const fallback = responses.get("/unknown/fallback");
  for (const [route, html] of [
    ["/", root],
    ["/community", community],
    ["/unknown/fallback", fallback],
  ]) {
    assertPublicEntryClaimBoundary(html, route);
  }
  for (const [route, html] of responses) {
    assert.match(html, /TiboTattle/u, route);
    for (const forbidden of [
      'src="./app.js"',
      'src="./data-client.js"',
      'src="./navigation.js"',
      'id="refresh-button"',
      'id="open-installed-app"',
      'id="contribution-form"',
      'id="identity-signin"',
      'class="dashboard-shell"',
      "data-dashboard-page=",
      "/api/local/",
    ]) {
      assert.equal(html.includes(forbidden), false, `${route}: ${forbidden}`);
    }
  }
  assert.match(root, /<h1 id="install-title">What the Codex allowance is really worth\.<\/h1>/u);
  assert.match(root, /id="community-daily-result"/u);
  assert.match(root, /id="installer-unavailable-action"[\s\S]*disabled/u);
  assert.match(root, /Public download coming soon\./u);
  assert.equal(community, root, "the community route must use the public entry alias");
  assert.match(privacy, /<h1 data-i18n="privacy.page.heading">Your dashboard belongs on your device\.<\/h1>/u);
  assert.match(privacy, /This website cannot read local Codex files\./u);
  assert.doesNotMatch(privacy, /<script\b/iu);
  assert.match(docs, /<h1>TiboTattle, from download to dashboard\.<\/h1>/u);
  assert.doesNotMatch(docs, /<script\b/iu);
  assert.equal(fallback, root, "the fallback must return the public entry, not the dashboard");

  for (const forbiddenAsset of [
    "app.js",
    "data-client.js",
    "lib.js",
    "work-usage-view.js",
    "navigation.js",
    "telemetry-envelope.js",
    "telemetry-shared.generated.js",
  ]) {
    const response = await fetch(`${routeServer.baseUrl}/${forbiddenAsset}`);
    assert.equal(response.status, 404, forbiddenAsset);
    assert.doesNotMatch(await response.text(), /LocalCompanionClient|id="refresh-button"/u);
  }

  const loopbackDashboard = await readFile(join(PUBLIC_SOURCE, "index.html"), "utf8");
  assert.match(loopbackDashboard, /<script type="module" src="\.\/app\.js"><\/script>/u);
  assert.match(loopbackDashboard, /id="refresh-button"/u);
});

test("arbitrary text fixture with a matching caller hash cannot enable installer metadata", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const plainPath = join(value.root, "not-an-installer.txt");
  const plainBytes = Buffer.from("plain text is not signed release evidence\n");
  await writeFile(plainPath, plainBytes);
  await assert.rejects(
    buildFixtureSite({
      ...releaseArgs(value),
      installerPath: plainPath,
      installerReleaseManifest: plainPath,
      installerSha256: createHash("sha256").update(plainBytes).digest("hex"),
    }),
    /release manifest|JSON|signed macOS/u,
  );
  assert.equal(
    await readFile(plainPath, "utf8"),
    plainBytes.toString(),
  );
  await assert.rejects(readFile(join(value.output, "release-site-manifest.json")));
});

test("release-site build withholds installer claims when the public artifact cannot be reverified", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  await assert.rejects(
    buildFixtureSite(releaseArgs(value), {
      verifyPublishedInstaller: async () => {
        throw new Error("Published installer digest does not match signed evidence");
      },
    }),
    /Published installer digest does not match signed evidence/u,
  );
  await assert.rejects(readFile(join(value.output, "release-site-manifest.json")));
});

test("published installer verification follows only public HTTPS redirects and rehashes bytes", async () => {
  const installerBytes = Buffer.from("signed installer bytes");
  const installerSha256 = createHash("sha256")
    .update(installerBytes)
    .digest("hex");
  const requests = [];
  const result = await verifyPublishedInstallerRemote({
    installerUrl: "https://downloads.usagemonitor.app/TiboTattle.dmg",
    expectedBytes: installerBytes.length,
    expectedSha256: installerSha256,
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      if (requests.length === 1) {
        return new Response(null, {
          headers: {
            location: "https://objects.usagemonitor.app/signed/TiboTattle.dmg?token=reviewed",
          },
          status: 302,
        });
      }
      return new Response(installerBytes, {
        headers: { "content-length": String(installerBytes.length) },
        status: 200,
      });
    },
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].options.redirect, "manual");
  assert.equal(
    requests[1].url,
    "https://objects.usagemonitor.app/signed/TiboTattle.dmg?token=reviewed",
  );
  assert.deepEqual(result, {
    bytes: installerBytes.length,
    finalUrl: "https://objects.usagemonitor.app/signed/TiboTattle.dmg?token=reviewed",
    sha256: installerSha256,
  });
  await assert.rejects(
    verifyPublishedInstallerRemote({
      installerUrl: "https://downloads.usagemonitor.app/TiboTattle.dmg",
      expectedBytes: installerBytes.length,
      expectedSha256: installerSha256,
      fetchImpl: async () => new Response(Buffer.from("wrong bytes"), {
        headers: { "content-length": "11" },
        status: 200,
      }),
    }),
    /byte length|digest/u,
  );
});

test("checked-in public source satisfies the complete release contract", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const result = await buildFixtureSite(
    releaseArgs(value, { source: PUBLIC_SOURCE }),
  );
  assert.equal(result.fileCount, 39);
  const manifest = JSON.parse(
    await readFile(join(value.output, "release-site-manifest.json"), "utf8"),
  );
  // The exact published surface: the community entry and the modules it
  // shares with the app, and nothing that needs the local companion.
  assert.deepEqual(
    manifest.files.map(({ path }) => path),
    [
      "404.html",
      "allowance-tank-renderer.js",
      "allowance-tanks.js",
      "apple.svg",
      "cache-reuse-matrix.css",
      "cache-reuse-matrix.js",
      "codex-color.svg",
      "community-data.js",
      "community-refresh.js",
      "community-view.js",
      "community.html",
      "community.js",
      "dashboard-ui.js",
      "docs.html",
      "feature-insights.js",
      "feature-tour.css",
      "feature-tour.js",
      "feature-value.png",
      "feature-week.js",
      "github.svg",
      "i18n.generated.js",
      "index.html",
      "install-cta.js",
      "last-known-good.js",
      "localization.js",
      "model-catalog.generated.js",
      "model-performance.css",
      "model-performance.js",
      "model-visuals.js",
      "privacy.html",
      "robots.txt",
      "sitemap.xml",
      "social-preview.png",
      "styles.css",
      "tibotattle-icon.png",
      "trends-horizon.js",
      "ui-format.js",
      "x.svg",
    ],
  );
  // The builder copies the community entry's real import closure, so extracting
  // a shared module cannot publish an index whose imports 404.
  const publishedNames = new Set(manifest.files.map(({ path }) => path));
  for (const publicAsset of [
    "apple.svg",
    "github.svg",
    "tibotattle-icon.png",
    "x.svg",
  ]) {
    assert.ok(publishedNames.has(publicAsset), `Missing public asset ${publicAsset}`);
  }
  const communityClosure = await collectWebModuleGraph({
    entrypoints: ["apps/web/public/community.js"],
    surface: "public release",
  });
  for (const relativeFile of communityClosure.relativeFiles) {
    const name = relativeFile.slice("apps/web/public/".length);
    assert.ok(
      publishedNames.has(name),
      `Release site imports ${name} but does not publish it`,
    );
  }
  const html = await readFile(join(value.output, "index.html"), "utf8");
  const communityHtml = await readFile(join(value.output, "community.html"), "utf8");
  const fallbackHtml = await readFile(join(value.output, "404.html"), "utf8");
  const docsHtml = await readFile(join(value.output, "docs.html"), "utf8");
  const privacyHtml = await readFile(join(value.output, "privacy.html"), "utf8");
  assertPublicEntryClaimBoundary(html);
  assertPublishedPlatformSelectorContract(html);
  assert.equal(communityHtml, html, "the community route output stays identical to the index");
  assert.equal(fallbackHtml, html, "the fallback output stays identical to the index");
  assert.match(html, /id="installer-compatibility"/u);
  assert.match(html, /id="release-notes-link"/u);
  assert.match(html, /href="\.\/docs\.html"/u);
  assert.match(html, /href="\.\/privacy\.html"/u);
  const guide = docsHtml.replace(/\s+/gu, " ");
  const privacy = privacyHtml.replace(/\s+/gu, " ");
  assert.match(guide, /id="unknown-model"/u);
  assert.match(guide, /Update local usage/u);
  assert.match(guide, /only “unknown” was saved, the name cannot be recovered/u);
  assert.match(privacy, /sharing can include model names in plain text/u);
  assert.match(privacy, /including names you give custom deployments/u);
  assert.match(privacy, /Only reviewed model names appear in public charts/u);
  for (const auxiliaryHtml of [docsHtml, privacyHtml]) {
    assert.match(auxiliaryHtml, /href="\.\/index\.html#download"/u);
    assert.doesNotMatch(auxiliaryHtml, /href="\.\/community\.html/u);
    assert.doesNotMatch(auxiliaryHtml, /<script/u);
  }
  assert.match(
    docsHtml,
    /<link rel="canonical" href="https:\/\/usagemonitor\.app\/docs">/u,
  );
  assert.match(
    docsHtml,
    /property="og:url" content="https:\/\/usagemonitor\.app\/docs"/u,
  );
  assert.match(
    privacyHtml,
    /<link rel="canonical" href="https:\/\/usagemonitor\.app\/privacy">/u,
  );
  assert.match(
    privacyHtml,
    /property="og:url" content="https:\/\/usagemonitor\.app\/privacy"/u,
  );
  assert.equal(
    await readFile(join(value.output, "sitemap.xml"), "utf8"),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      "  <url><loc>https://usagemonitor.app/</loc></url>",
      "  <url><loc>https://usagemonitor.app/docs</loc></url>",
      "  <url><loc>https://usagemonitor.app/privacy</loc></url>",
      "</urlset>",
      "",
    ].join("\n"),
  );
  // The install call to action and the community view are present; the
  // companion-only dashboard surfaces are not.
  assert.match(html, /id="installer-link"/u);
  assert.match(html, /id="community-daily-result"/u);
  assert.match(html, /src="\.\/community\.js"/u);
  assert.match(
    html,
    /id="community-method-summary"[^>]*>Explore the contribution history<\/summary>/u,
  );
  assert.match(html, /id="installer-sha256-copy"/u);
  assert.doesNotMatch(html, /The community signal|installer-verification/u);
  const publishedHtml = [html, docsHtml, privacyHtml].join("\n");
  for (
    const dashboardOnly of [
      "./app.js",
      "./data-client.js",
      "./lib.js",
      "./navigation.js",
      "./admin-client.js",
      "./admin.css",
      "./admin.html",
      "./admin.js",
      'id="contribution-form"',
      'id="identity-signin"',
      'id="connect-community"',
      'id="quota-cards"',
      'id="weekly-chart"',
      'id="refresh-button"',
      'id="open-installed-app"',
    ]
  ) {
    assert.equal(publishedHtml.includes(dashboardOnly), false, dashboardOnly);
  }
  for (const privateModule of [
    "app.js",
    "data-client.js",
    "lib.js",
    "work-usage-view.js",
    "navigation.js",
    "telemetry-envelope.js",
    "telemetry-shared.generated.js",
  ]) {
    assert.equal(publishedNames.has(privateModule), false, privateModule);
  }
  const publishedJavaScript = (
    await Promise.all(
      manifest.files
        .filter(({ path }) => path.endsWith(".js"))
        .map(({ path }) => readFile(join(value.output, path), "utf8")),
    )
  ).join("\n");
  const publishedCommunityEntry = await readFile(
    join(value.output, "community.js"),
    "utf8",
  );
  assert.doesNotMatch(
    publishedCommunityEntry,
    /renderCommunityEstimate|estimateContainer|estimateHero|estimateStates|id="community-estimate/u,
  );
  for (const privateCapability of [
    "/api/local",
    "/identity/",
    "/me/contributions",
    "LocalCompanionClient",
    "createTelemetryEnvelope",
    "deleteParticipant",
  ]) {
    assert.equal(
      publishedJavaScript.includes(privateCapability),
      false,
      privateCapability,
    );
  }
  assert.match(publishedJavaScript, /COMMUNITY_ROOT = "\/api\/v1"/u);
  assert.match(publishedJavaScript, /community\/daily/u);
  // The public entry no longer requests the sealed weekly aggregate; the
  // published JavaScript must not carry that URL.
  assert.doesNotMatch(publishedJavaScript, /stats\/aggregate/u);
  assert.doesNotMatch(
    html,
    /<meta name="usage-monitor-installer-bytes" content="">/u,
  );
});

test("release-site build rejects an unreviewed script reference", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  await writeFile(
    join(value.source, "community.html"),
    `${sourceHtml()}<script src="./app.js"></script>\n`,
  );

  await assert.rejects(
    buildFixtureSite(releaseArgs(value)),
    /Public HTML may load only community\.js/u,
  );
});

test("release-site build fails closed before staging dashboard-only source", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  await writeFile(
    join(value.source, "data-client.js"),
    "export const localOnly = true;\n",
  );
  await writeFile(
    join(value.source, "community.js"),
    'import "./data-client.js";\nexport const publicEntry = true;\n',
  );
  await assert.rejects(
    buildFixtureSite(releaseArgs(value)),
    /dashboard-only source: data-client\.js/u,
  );
  await assert.rejects(
    readFile(join(value.output, "release-site-manifest.json")),
    { code: "ENOENT" },
  );

  await writeFile(
    join(value.source, "community.js"),
    'export const publicEntry = true;\n',
  );
  await writeFile(
    join(value.source, "community.html"),
    `${sourceHtml()}<section class="dashboard-shell"></section>\n`,
  );
  await assert.rejects(
    buildFixtureSite(releaseArgs(value)),
    /local-only route or control: class="dashboard-shell"/u,
  );
  await assert.rejects(
    readFile(join(value.output, "release-site-manifest.json")),
    { code: "ENOENT" },
  );
});

test("release-site build rejects an unreviewed public page", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  await writeFile(
    join(value.source, "community.html"),
    `${sourceHtml()}<a href="./account.html">Account</a>\n`,
  );

  await assert.rejects(
    buildFixtureSite(releaseArgs(value)),
    /Public source contains an unreviewed HTML page: account\.html/u,
  );
});

test("release-site build keeps auxiliary public pages static", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  await writeFile(
    join(value.source, "community.html"),
    `${sourceHtml()}<a href="./docs.html">Docs</a>\n`,
  );
  await writeFile(
    join(value.source, "docs.html"),
    '<!doctype html><a href="./community.html">Home</a><script>void 0</script>\n',
  );

  await assert.rejects(
    buildFixtureSite(releaseArgs(value)),
    /Public auxiliary page must be static and script-free: docs\.html/u,
  );
});

test("release-site build resolves alternate quoting in auxiliary page links", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  await writeFile(
    join(value.source, "community.html"),
    `${sourceHtml()}<a href='./docs.html'>Docs</a>\n`,
  );
  await writeFile(
    join(value.source, "docs.html"),
    "<!doctype html><html><head></head><body><a href='./community.html#download'>Download</a></body></html>\n",
  );

  await buildFixtureSite(releaseArgs(value));
  const docsHtml = await readFile(join(value.output, "docs.html"), "utf8");
  assert.match(docsHtml, /href='\.\/index\.html#download'/u);
  assert.doesNotMatch(docsHtml, /community\.html/u);
  assert.match(
    docsHtml,
    /<link rel="canonical" href="https:\/\/usagemonitor\.app\/docs">/u,
  );
  assert.match(
    docsHtml,
    /property="og:url" content="https:\/\/usagemonitor\.app\/docs"/u,
  );
});

test("release-site build fails closed for unsafe or incomplete release metadata", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const base = releaseArgs(value);

  await assert.rejects(
    buildFixtureSite({
      ...base,
      installerUrl: "http://downloads.usagemonitor.app/app.dmg",
    }),
    /public HTTPS/u,
  );
  await assert.rejects(
    buildFixtureSite({
      ...base,
      installerUrl: "https://example.com/app.dmg",
    }),
    /public HTTPS/u,
  );
  await assert.rejects(
    buildFixtureSite({ ...base, siteUrl: "https://usagemonitor.app" }),
    /must end with \//u,
  );
  await assert.rejects(
    buildFixtureSite({
      ...base,
      supportUrl: "https://usagemonitor.app/support?source=release",
    }),
    /no port, query, or fragment/u,
  );
  await assert.rejects(
    buildFixtureSite({ ...base, installerVersion: "v1.2.3" }),
    /numeric three- or four-part/u,
  );
  await assert.rejects(
    buildFixtureSite({ ...base, installerSha256: "A".repeat(64) }),
    /lowercase hexadecimal/u,
  );
  await assert.rejects(
    buildFixtureSite({ ...base, minimumMacos: "latest" }),
    /canonical version/u,
  );
  await assert.rejects(
    buildFixtureSite({ ...base, architectures: "arm64,amd64" }),
    /Architectures must be exactly arm64/u,
  );
  await assert.rejects(
    buildFixtureSite({ ...base, privacyUrl: "" }),
    /Site metadata and artifact paths are incomplete/u,
  );
});

test("release-site build rejects Intel and universal compatibility declarations", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const base = releaseArgs(value);

  for (const architectures of [
    "x86_64",
    "arm64,x86_64",
    "universal",
    "arm64,universal",
  ]) {
    await assert.rejects(
      buildFixtureSite({ ...base, architectures }),
      {
        name: "TypeError",
        message:
          "Architectures must be exactly arm64; Intel and universal releases are not supported",
      },
      `must reject ${architectures}`,
    );
  }
});

test("release-site build compares digest, dimensions, and regular artifact paths", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));

  await assert.rejects(
    buildFixtureSite({
      ...releaseArgs(value),
      installerSha256: "0".repeat(64),
    }),
    /does not match the signed macOS release manifest/u,
  );

  const wrongSize = join(value.root, "wrong-size.png");
  await writeFile(wrongSize, grayscalePng(1199, 630));
  await assert.rejects(
    buildFixtureSite({
      ...releaseArgs(value),
      socialImage: wrongSize,
    }),
    /exactly 1200x630/u,
  );

  const linkedInstaller = join(value.root, "linked.dmg");
  await symlink(value.installerPath, linkedInstaller);
  await assert.rejects(
    buildFixtureSite({
      ...releaseArgs(value),
      installerPath: linkedInstaller,
    }),
    /must not traverse a symbolic link|does not match the release manifest artifact/u,
  );

  const linkedSource = join(value.root, "source-link");
  await symlink(value.source, linkedSource);
  await assert.rejects(
    buildFixtureSite({
      ...releaseArgs(value),
      source: linkedSource,
    }),
    /Public source must not traverse a symbolic link/u,
  );

  const outputTarget = join(value.root, "release-target");
  await mkdir(outputTarget);
  const linkedOutput = join(value.root, "release-link");
  await symlink(outputTarget, linkedOutput);
  await assert.rejects(
    buildFixtureSite({
      ...releaseArgs(value),
      output: linkedOutput,
    }),
    /Release output must not traverse a symbolic link/u,
  );
});

test("release-site build never replaces an existing output without explicit scope", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const base = releaseArgs(value);
  await buildFixtureSite(base);
  await assert.rejects(buildFixtureSite(base), /Output already exists/u);
  await buildFixtureSite({ ...base, replace: true });
  assert.equal(
    JSON.parse(
      await readFile(join(value.output, "release-site-manifest.json"), "utf8"),
    ).schemaVersion,
    PUBLIC_RELEASE_MANIFEST_SCHEMA,
  );
});

test("release-site source must expose each empty metadata slot exactly once", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  await writeFile(
    join(value.source, "community.html"),
    sourceHtml().replace(
      '<meta name="usage-monitor-installer-url" content="">',
      '<meta name="usage-monitor-installer-url" content="already-filled">',
    ),
  );
  await assert.rejects(
    buildFixtureSite(releaseArgs(value)),
    /exactly one empty usage-monitor-installer-url/u,
  );
});

test("release-site source rejects local app-open controls", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  await writeFile(
    join(value.source, "community.html"),
    `${sourceHtml()}<a id="open-installed-app">Open</a>\n`,
  );
  await assert.rejects(
    buildFixtureSite(releaseArgs(value)),
    /local-only route or control: id="open-installed-app"/u,
  );
});

// ---------------------------------------------------------------------------
// The static catalog feed uses unsigned historical anchors and synthetic signed
// successors, with trust injected only into the test build.
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function derivedCatalogTestKey(label, keyId) {
  const seed = createHash("sha256").update(label, "utf8").digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" })
    .subarray(12).toString("base64");
  return Object.freeze({ keyId, privateKey, trust: Object.freeze({ keyId, publicKey }) });
}

const GOLDEN = derivedCatalogTestKey("tibotattle-catalog-golden-test-key-v1", "catalog-test-golden-a");
const GOLDEN_B = derivedCatalogTestKey("tibotattle-catalog-golden-test-key-b-v1", "catalog-test-golden-b");
const GOLDEN_TRUST = Object.freeze({
  trustedKeys: Object.freeze([GOLDEN.trust]),
  anchors: CATALOG_ANCHORED_PAYLOAD_DIGESTS,
});

function signedCatalogEnvelope(payloadText, key = GOLDEN) {
  const bytes = Buffer.from(payloadText, "utf8");
  return JSON.stringify({
    format: CATALOG_ENVELOPE_FORMAT,
    keyId: key.keyId,
    payload: encodeBase64Url(bytes),
    signature: encodeBase64Url(signBytes(null, catalogSignedMessage(bytes), key.privateKey)),
  });
}

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * A published directory at `<root>/config/catalog/published` (the path the
 * feed provenance names) holding payloads 1..`payloads` and envelopes
 * 1..`signed`, each envelope signed by `keys[version]` or the golden key.
 */
async function publishedCatalogFixture(value, { payloads = 4, signed = 4, promoted = signed, keys = {} } = {}) {
  const directory = join(value.root, "checkout", ...CATALOG_PUBLISHED_DIRECTORY.split("/"));
  await mkdir(directory, { recursive: true });
  const envelopes = {};
  for (let version = 1; version <= payloads; version += 1) {
    await writeFile(join(directory, catalogPublishedFileName(version, "payload")), CATALOG_PAYLOADS[version]);
    if (version >= 3 && version <= signed) {
      envelopes[version] = signedCatalogEnvelope(CATALOG_PAYLOADS[version], keys[version] ?? GOLDEN);
      await writeFile(join(directory, catalogPublishedFileName(version, "envelope")), envelopes[version]);
    }
  }
  if (promoted >= 4 && promoted <= signed && Object.keys(keys).length === 0) {
    const verified = await verifyPublishedCatalog(await readPublishedCatalog({ directory }), { catalogTrust: GOLDEN_TRUST });
    await writeFile(join(directory, catalogPublishedFileName(promoted, "promotion")),
      createCatalogPromotionReceipt(verified, promoted));
  }
  return { directory, envelopes };
}

async function readSiteManifest(output) {
  return JSON.parse(await readFile(join(output, "release-site-manifest.json"), "utf8"));
}

test("the checked-in source with the committed catalog publishes exactly the expected feed", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const result = await buildFixtureSite(
    releaseArgs(value, { source: PUBLIC_SOURCE }),
    { catalogPublishedDirectory: REPOSITORY_CATALOG_DIRECTORY },
  );
  const feed = catalogFeedFiles(await verifyPublishedCatalog(
    await readPublishedCatalog({ directory: REPOSITORY_CATALOG_DIRECTORY }),
    { publishedOnly: true },
  ));
  const manifest = await readSiteManifest(value.output);
  const reference = await buildFixtureSite(
    releaseArgs(value, { source: PUBLIC_SOURCE, output: join(value.root, "reference") }),
  );
  const referenceManifest = await readSiteManifest(join(value.root, "reference"));
  assert.equal(reference.fileCount, 39);
  assert.deepEqual(
    manifest.files.map(({ path }) => path).sort(),
    [...referenceManifest.files.map(({ path }) => path), ...feed.map(({ path }) => path)].sort(),
  );
  assert.equal(result.fileCount, reference.fileCount + feed.length);
  assert.equal(Object.hasOwn(manifest, "catalogFeed"), feed.length > 0);
  assert.deepEqual(result.catalogFeed, manifest.catalogFeed ?? null);
  for (const file of feed) {
    assert.equal(await readFile(join(value.output, ...file.path.split("/")), "utf8"), file.text, file.path);
  }
});

test("the feed serves one file per signed version from 3 and latest equal to the highest", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const { directory, envelopes } = await publishedCatalogFixture(value);
  const result = await buildFixtureSite(releaseArgs(value), {
    catalogPublishedDirectory: directory,
    catalogTrust: GOLDEN_TRUST,
  });
  const manifest = await readSiteManifest(value.output);
  const served = {
    "catalog/v1/manifest-3.json": envelopes[3],
    "catalog/v1/manifest-4.json": envelopes[4],
    "catalog/v1/latest.json": envelopes[4],
  };
  for (const [path, text] of Object.entries(served)) {
    assert.equal(await readFile(join(value.output, ...path.split("/")), "utf8"), text, path);
  }
  await assert.rejects(lstat(join(value.output, "catalog", "v1", "manifest-1.json")), { code: "ENOENT" });
  assert.equal(result.fileCount, 13 + 3);

  // The block sits right after the source closure and names the served files.
  const keys = Object.keys(manifest);
  assert.equal(keys.indexOf("catalogFeed"), keys.indexOf("source") + 1);
  const block = manifest.catalogFeed;
  assert.deepEqual(result.catalogFeed, block);
  assert.equal(block.schemaVersion, CATALOG_FEED_MANIFEST_SCHEMA);
  assert.equal(block.channel, "production");
  assert.equal(block.latestVersion, 4);
  assert.deepEqual(block.files, Object.entries(served).map(([path, text]) => {
    const version = path.endsWith("manifest-3.json") ? 3 : 4;
    return {
      path,
      version,
      sourcePath: catalogPublishedFileName(version, "envelope"),
      bytes: Buffer.byteLength(text),
      sha256: sha256Hex(text),
      digest: NODE_CATALOG_CRYPTO.digest(CATALOG_PAYLOADS[version]),
      keyId: GOLDEN.keyId,
    };
  }));
  // Source provenance includes the served envelopes and the promotion receipt.
  assert.equal(block.source.root, CATALOG_PUBLISHED_DIRECTORY);
  assert.equal(block.source.repositoryCommit, null);
  assert.deepEqual(block.source.files, [...[3, 4].map((version) => ({
    path: catalogPublishedFileName(version, "envelope"),
    bytes: Buffer.byteLength(envelopes[version]),
    sha256: sha256Hex(envelopes[version]),
  })), {
    path: catalogPublishedFileName(4, "promotion"),
    bytes: (await readFile(join(directory, catalogPublishedFileName(4, "promotion")))).length,
    sha256: sha256Hex(await readFile(join(directory, catalogPublishedFileName(4, "promotion")), "utf8")),
  }]);
  assert.equal(block.source.sha256, sha256Hex(JSON.stringify(block.source.files)));
  // The served files are ordinary manifest rows too.
  for (const [path, text] of Object.entries(served)) {
    assert.deepEqual(manifest.files.find((row) => row.path === path),
      { path, bytes: Buffer.byteLength(text), sha256: sha256Hex(text) }, path);
  }
  // Pending payloads and the version-1 envelope are never published.
  assert.equal(manifest.files.some(({ path }) => /payload|promotion|manifest-1\.json/u.test(path)), false);

  // The production pins never trust the golden key: the build refuses before any output.
  const production = releaseArgs(value, { output: join(value.root, "production") });
  await assert.rejects(
    buildFixtureSite(production, { catalogPublishedDirectory: directory }),
    /^CatalogPublicationError: CATALOG_PUBLICATION_ENVELOPE_INVALID config\/catalog\/published\/manifest-0003\.envelope\.json$/mu,
  );
  await assert.rejects(lstat(production.output), { code: "ENOENT" });
});

test("no feed is served until version 3 is signed, and pending payloads are never published", async (t) => {
  for (const [name, options, expectedPaths] of [
    ["prepared version 3", { payloads: 3, signed: 0 }, []],
    ["version 4 pending", { signed: 3 }, ["catalog/v1/latest.json", "catalog/v1/manifest-3.json"]],
    ["version 4 staged", { signed: 4, promoted: 3 }, ["catalog/v1/latest.json", "catalog/v1/manifest-3.json", "catalog/v1/manifest-4.json"]],
  ]) {
    const value = await fixture();
    t.after(() => rm(value.root, { recursive: true, force: true }));
    const { directory, envelopes } = await publishedCatalogFixture(value, options);
    const result = await buildFixtureSite(releaseArgs(value), {
      catalogPublishedDirectory: directory,
      catalogTrust: GOLDEN_TRUST,
    });
    const manifest = await readSiteManifest(value.output);
    const catalogPaths = manifest.files.map(({ path }) => path).filter((path) => path.startsWith("catalog/")).sort();
    assert.deepEqual(catalogPaths, expectedPaths, name);
    assert.equal(result.fileCount, 13 + expectedPaths.length, name);
    if (expectedPaths.length === 0) {
      assert.equal(Object.hasOwn(manifest, "catalogFeed"), false, name);
      assert.equal(result.catalogFeed, null, name);
      await assert.rejects(lstat(join(value.output, "catalog")), { code: "ENOENT" }, name);
    } else {
      assert.equal(manifest.catalogFeed.latestVersion, 3, name);
      assert.equal(await readFile(join(value.output, "catalog", "v1", "latest.json"), "utf8"), envelopes[3], name);
    }
  }
});

test("an invalid or misplaced published catalog fails the build before any output", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const refusal = async (directory, pattern, label, overrides = {}) => {
    const output = join(value.root, `out-${label}`);
    await assert.rejects(buildFixtureSite(releaseArgs(value, { output }), {
      catalogPublishedDirectory: directory,
      catalogTrust: GOLDEN_TRUST,
      ...overrides,
    }), pattern, label);
    await assert.rejects(lstat(output), { code: "ENOENT" }, label);
  };

  // An envelope signed by an untrusted key, and a tampered envelope.
  const untrusted = await publishedCatalogFixture({ root: join(value.root, "untrusted") }, { keys: { 3: GOLDEN_B } });
  await refusal(untrusted.directory,
    /CATALOG_PUBLICATION_ENVELOPE_INVALID config\/catalog\/published\/manifest-0003\.envelope\.json/u, "untrusted");
  const tampered = await publishedCatalogFixture({ root: join(value.root, "tampered") });
  const parsed = JSON.parse(tampered.envelopes[3]);
  const at = parsed.payload.indexOf("A", 200);
  await writeFile(join(tampered.directory, catalogPublishedFileName(3, "envelope")),
    JSON.stringify({ ...parsed, payload: `${parsed.payload.slice(0, at)}B${parsed.payload.slice(at + 1)}` }));
  await refusal(tampered.directory,
    /CATALOG_PUBLICATION_ENVELOPE_INVALID config\/catalog\/published\/manifest-0003\.envelope\.json/u, "tampered");
  // An unknown entry in the closed directory.
  const unknown = await publishedCatalogFixture({ root: join(value.root, "unknown") });
  await writeFile(join(unknown.directory, "notes.txt"), "not a published record\n");
  await refusal(unknown.directory, /CATALOG_PUBLICATION_DIRECTORY_INVALID config\/catalog\/published/u, "unknown");

  // A verified feed outside config/catalog/published cannot claim that provenance root.
  const elsewhere = join(value.root, "elsewhere", "records");
  await mkdir(elsewhere, { recursive: true });
  for (const version of [1, 2, 3]) {
    await writeFile(join(elsewhere, catalogPublishedFileName(version, "payload")), CATALOG_PAYLOADS[version]);
    if (version >= 3) await writeFile(join(elsewhere, catalogPublishedFileName(version, "envelope")),
      signedCatalogEnvelope(CATALOG_PAYLOADS[version]));
  }
  await refusal(elsewhere, /CATALOG_PUBLICATION_FEED_INVALID catalogFeed\.source/u, "elsewhere");

  // A symlinked directory, a relative path, and an output that contains the records.
  const linked = join(value.root, "linked");
  await symlink(untrusted.directory, linked);
  await refusal(linked, /must not traverse a symbolic link/u, "linked");
  await refusal("config/catalog/published", /must be an absolute path/u, "relative");
  const records = await publishedCatalogFixture({ root: join(value.root, "records") });
  await assert.rejects(buildFixtureSite(releaseArgs(value, { output: join(value.root, "records", "checkout") }), {
    catalogPublishedDirectory: records.directory,
    catalogTrust: GOLDEN_TRUST,
  }), /Release output must stay outside the published catalog records/u);
  assert.equal(await readFile(join(records.directory, catalogPublishedFileName(3, "envelope")), "utf8"),
    records.envelopes[3]);
});

test("a published record changed during the build fails it after the feed is written", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const { directory } = await publishedCatalogFixture(value);
  await assert.rejects(buildFixtureSite(releaseArgs(value), {
    catalogPublishedDirectory: directory,
    catalogTrust: GOLDEN_TRUST,
    // Runs after the feed was selected and before any output is written.
    validateInstallerArtifact: async () => {
      await writeFile(join(directory, catalogPublishedFileName(3, "envelope")),
        signedCatalogEnvelope(CATALOG_PAYLOADS[3], GOLDEN_B));
    },
  }), /Published catalog record changed after provenance capture: manifest-0003\.envelope\.json/u);
  await assert.rejects(lstat(join(value.output, "release-site-manifest.json")), { code: "ENOENT" });
});

test("the builder's feed output passes the production staging guard's site and feed checks", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const { directory, envelopes } = await publishedCatalogFixture(value);
  await buildFixtureSite(releaseArgs(value, { source: PUBLIC_SOURCE }), {
    catalogPublishedDirectory: directory,
    catalogTrust: GOLDEN_TRUST,
  });
  const rows = await verifyGeneratedCommunityAssetTree(value.output, { catalogTrust: GOLDEN_TRUST });
  // The 38 checked-in site files, the three feed files and the release manifest.
  assert.equal(rows.length, 38 + 3 + 1);
  assert.deepEqual(
    rows.filter(({ path }) => path.startsWith("catalog/")).map(({ path, sha256 }) => [path, sha256]).sort(),
    [
      ["catalog/v1/latest.json", sha256Hex(envelopes[4])],
      ["catalog/v1/manifest-3.json", sha256Hex(envelopes[3])],
      ["catalog/v1/manifest-4.json", sha256Hex(envelopes[4])],
    ],
  );
  // Under the production pins the same tree is refused at the first feed row.
  await assert.rejects(verifyGeneratedCommunityAssetTree(value.output),
    /catalog feed is invalid: row 0 does not verify \(CATALOG_KEY_UNTRUSTED\)/u);
});
