import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { createProductionDistributionMetadata } from "../apps/electron/desktop-updater.js";
import { buildElectronApp } from "../scripts/build-electron-app.mjs";
import {
  ELECTRON_SHELL_RUNTIME_FILES,
  ELECTRON_UPDATER_RUNTIME_PACKAGE_PINS,
  assertStagedElectronShellModuleLinkage,
} from "../scripts/build-electron-runtime.mjs";
import {
  parseProductionCandidateArguments,
  productionElectronCandidatePlan,
} from "../scripts/package-electron-production.mjs";
import { DEPLOYMENT_ENDPOINTS } from "../config/deployment-endpoints.js";
import { RELEASE_VERSION } from "../config/release-manifest.js";
import {
  resolveSignedMacOSBundleVersion,
  isAppleMacOSBundleVersion,
  compareAppleMacOSBundleVersions,
} from "../scripts/macos-bundle-version.js";

const require = createRequire(import.meta.url);
const POLICY = require("../config/electron-production-distribution.cjs");
const ELECTRON_BUILDER_REQUIRE = createRequire(require.resolve("electron-builder/package.json"));
const { AppInfo } = ELECTRON_BUILDER_REQUIRE("app-builder-lib/out/appInfo");
const semver = ELECTRON_BUILDER_REQUIRE("semver");
const BUILDER_CONFIG_PATH = resolve("apps/electron/electron-builder.production.config.cjs");
const DEVELOPMENT_BUILDER_CONFIG_PATH = resolve("apps/electron/electron-builder.config.cjs");
const PRODUCTION_SOURCE_WORKFLOW_PATH = resolve(
  ".github/workflows/electron-production-source-preparation.yml",
);
const SOURCE_REVISION = "a".repeat(40);
const BUILD_NUMBER = "20260906";
const REHEARSAL_VERSION_CORE = RELEASE_VERSION.replace(/\d+$/u, (patch) => String(Number(patch) + 1));
const REHEARSAL_CURRENT_VERSION = `${REHEARSAL_VERSION_CORE}-native-to-electron-handover.1`;
const REHEARSAL_NEXT_VERSION = `${REHEARSAL_VERSION_CORE}-native-to-electron-handover.2`;

test("stable Mac incoming upgrades retain the verified native 018 public key exactly", () => {
  const publicEDKey = POLICY.PRODUCTION_ELECTRON_NATIVE_SPARKLE_PUBLIC_ED_KEY;
  // Both hash-verified native 0.1.18 DMGs contain this decoded public-key digest.
  assert.equal(createHash("sha256").update(Buffer.from(publicEDKey, "base64")).digest("hex"),
    "ae8a8e00311a4cfc1e7e7f2eedcf7fa53d6bc197997c912a0b8f908e54a28fbf");
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    assert.deepEqual(POLICY.assertProductionElectronMacOSIncomingUpgradeMetadata({ target, publicEDKey }),
      { publicEDKey });
    for (const invalid of [undefined, null, "", publicEDKey + "\n", "A".repeat(43) + "=", [publicEDKey]]) {
      assert.throws(() => POLICY.assertProductionElectronMacOSIncomingUpgradeMetadata({
        target, publicEDKey: invalid,
      }), /retain the native stable public key/u);
    }
  }
  for (const target of [undefined, "darwin", "win32-x64", "linux-x64", ["darwin-arm64"]]) {
    assert.throws(() => POLICY.assertProductionElectronMacOSIncomingUpgradeMetadata({ target, publicEDKey }),
      /retain the native stable public key/u);
  }
});

test("signed Mac allocation is independent of candidate provenance and advances native 018", () => {
  const nativeVersion = resolveSignedMacOSBundleVersion("0.1.18", "stable");
  assert.equal(nativeVersion, "1026");
  assert.equal(resolveSignedMacOSBundleVersion("0.1.21", "stable"), "1028");
  assert.equal(compareAppleMacOSBundleVersions(nativeVersion, "1028"), -1);
  assert.equal(isAppleMacOSBundleVersion("1028"), true);
  assert.equal(isAppleMacOSBundleVersion("2026091105"), false);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    for (const buildNumber of ["2026091105", "2026091106"]) {
      const input = { target, version: "0.1.21", buildNumber };
      assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1028");
      assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion: "1028", bundleShortVersion: "0.1.21",
      }), { bundleVersion: "1028", bundleShortVersion: "0.1.21" });
      for (const bundleVersion of [undefined, "1026", "1028.0", buildNumber]) {
        assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
          ...input, bundleVersion, bundleShortVersion: "0.1.21",
        }), /reviewed production allocation/u);
      }
      for (const bundleShortVersion of [undefined, "0.1.20", "1028"]) {
        assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
          ...input, bundleVersion: "1028", bundleShortVersion,
        }), /reviewed production allocation/u);
      }
      assert.throws(() => POLICY.productionElectronBuildVersionForTarget({
        ...input, version: "9999.99.99",
      }), /explicit signed bundle version allocation/u);
    }
  }
});

test("022 allocation advances released021 on both Mac architectures without accepting timestamp aliases", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.22", "stable"), "1029");
  assert.equal(compareAppleMacOSBundleVersions("1028", "1029"), -1);
  assert.equal(isAppleMacOSBundleVersion("1029"), true);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    for (const buildNumber of ["2026091108", "2026091201"]) {
      const input = { target, version: "0.1.22", buildNumber };
      assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1029");
      assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion: "1029", bundleShortVersion: "0.1.22",
      }), { bundleVersion: "1029", bundleShortVersion: "0.1.22" });
      for (const bundleVersion of [undefined, "1028", "1029.0", buildNumber]) {
        assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
          ...input, bundleVersion, bundleShortVersion: "0.1.22",
        }), /reviewed production allocation/u);
      }
      assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion: "1029", bundleShortVersion: "0.1.21",
      }), /reviewed production allocation/u);
    }
  }
});

test("023 allocation advances released 022 on both Mac architectures independently of provenance", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.23", "stable"), "1030");
  assert.equal(compareAppleMacOSBundleVersions("1029", "1030"), -1);
  assert.equal(isAppleMacOSBundleVersion("1030"), true);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    for (const buildNumber of ["2026091301", "2026091302"]) {
      const input = { target, version: "0.1.23", buildNumber };
      assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1030");
      assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion: "1030", bundleShortVersion: "0.1.23",
      }), { bundleVersion: "1030", bundleShortVersion: "0.1.23" });
      for (const bundleVersion of [undefined, "1029", "1030.0", buildNumber]) {
        assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
          ...input, bundleVersion, bundleShortVersion: "0.1.23",
        }), /reviewed production allocation/u);
      }
      for (const bundleShortVersion of [undefined, "0.1.22", "1030"]) {
        assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
          ...input, bundleVersion: "1030", bundleShortVersion,
        }), /reviewed production allocation/u);
      }
    }
  }
});

test("024 allocation advances unpublished candidate 1031 on both Mac architectures independently of provenance", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.24", "stable"), "1032");
  assert.equal(compareAppleMacOSBundleVersions("1031", "1032"), -1);
  assert.equal(isAppleMacOSBundleVersion("1032"), true);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    for (const buildNumber of ["2026092201", "2026092202"]) {
      const input = { target, version: "0.1.24", buildNumber };
      assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1032");
      assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion: "1032", bundleShortVersion: "0.1.24",
      }), { bundleVersion: "1032", bundleShortVersion: "0.1.24" });
      for (const bundleVersion of [undefined, "1030", "1031", "1032.0", buildNumber]) {
        assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
          ...input, bundleVersion, bundleShortVersion: "0.1.24",
        }), /reviewed production allocation/u);
      }
      for (const bundleShortVersion of [undefined, "0.1.23", "1032"]) {
        assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
          ...input, bundleVersion: "1032", bundleShortVersion,
        }), /reviewed production allocation/u);
      }
    }
  }
});

test("027 allocation advances released 026 on both Mac architectures independently of provenance", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.26", "stable"), "1034");
  assert.equal(resolveSignedMacOSBundleVersion("0.1.27", "stable"), "1035");
  assert.equal(compareAppleMacOSBundleVersions("1034", "1035"), -1);
  assert.equal(isAppleMacOSBundleVersion("1035"), true);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    for (const buildNumber of ["2026100301", "2026100302"]) {
      const input = { target, version: "0.1.27", buildNumber };
      assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1035");
      assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion: "1035", bundleShortVersion: "0.1.27",
      }), { bundleVersion: "1035", bundleShortVersion: "0.1.27" });
      for (const bundleVersion of [undefined, "1033", "1034", "1035.0", buildNumber]) {
        assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
          ...input, bundleVersion, bundleShortVersion: "0.1.27",
        }), /reviewed production allocation/u);
      }
      for (const bundleShortVersion of [undefined, "0.1.26", "1035"]) {
        assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
          ...input, bundleVersion: "1035", bundleShortVersion,
        }), /reviewed production allocation/u);
      }
      assert.throws(() => POLICY.productionElectronBuildVersionForTarget({
        ...input, version: "9999.99.99",
      }), /explicit signed bundle version allocation/u);
    }
  }
});

test("028 has a new reviewed Mac allocation while provenance and frozen 027 remain independent", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.27", "stable"), "1035");
  assert.equal(resolveSignedMacOSBundleVersion("0.1.28", "stable"), "1036");
  assert.equal(compareAppleMacOSBundleVersions("1035", "1036"), -1);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    const input = { target, version: "0.1.28", buildNumber: "2026100901" };
    assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1036");
    assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
      bundleVersion: "1036", bundleShortVersion: "0.1.28" }), { bundleVersion: "1036", bundleShortVersion: "0.1.28" });
    for (const bundleVersion of ["1034", "1035", "1036.0", input.buildNumber, undefined]) {
      assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
        bundleVersion, bundleShortVersion: "0.1.28" }), /reviewed production allocation/u);
    }
    assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
      bundleVersion: "1036", bundleShortVersion: "0.1.27" }), /reviewed production allocation/u);
  }
  assert.equal(resolveSignedMacOSBundleVersion("9999.99.99", "stable"), null);
});

test("029 has a new reviewed Mac allocation while provenance and frozen 028 remain independent", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.28", "stable"), "1036");
  assert.equal(resolveSignedMacOSBundleVersion("0.1.29", "stable"), "1037");
  assert.equal(compareAppleMacOSBundleVersions("1036", "1037"), -1);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    const input = { target, version: "0.1.29", buildNumber: "2026102601" };
    assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1037");
    assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
      bundleVersion: "1037", bundleShortVersion: "0.1.29" }), { bundleVersion: "1037", bundleShortVersion: "0.1.29" });
    for (const bundleVersion of ["1034", "1036", "1037.0", input.buildNumber, undefined]) {
      assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
        bundleVersion, bundleShortVersion: "0.1.29" }), /reviewed production allocation/u);
    }
    assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
      bundleVersion: "1037", bundleShortVersion: "0.1.28" }), /reviewed production allocation/u);
  }
  assert.equal(resolveSignedMacOSBundleVersion("9999.99.99", "stable"), null);
});

test("030 advances both production Mac bundles while keeping build provenance independent", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.29", "stable"), "1037");
  assert.equal(resolveSignedMacOSBundleVersion("0.1.30", "stable"), "1038");
  assert.equal(compareAppleMacOSBundleVersions("1037", "1038"), -1);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    const input = { target, version: "0.1.30", buildNumber: "2026112101" };
    assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1038");
    assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
      bundleVersion: "1038", bundleShortVersion: "0.1.30" }), { bundleVersion: "1038", bundleShortVersion: "0.1.30" });
    for (const bundleVersion of ["1037", "1038.0", input.buildNumber, undefined]) {
      assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
        bundleVersion, bundleShortVersion: "0.1.30" }), /reviewed production allocation/u);
    }
    assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
      bundleVersion: "1038", bundleShortVersion: "0.1.29" }), /reviewed production allocation/u);
  }
});

test("031 advances both production Mac bundles with independent provenance", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.30", "stable"), "1038");
  assert.equal(compareAppleMacOSBundleVersions("1038", "1039"), -1);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    const input = { target, version: "0.1.31", buildNumber: "2026112701" };
    assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1039");
    assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
      bundleVersion: "1039", bundleShortVersion: "0.1.31" }), { bundleVersion: "1039", bundleShortVersion: "0.1.31" });
    for (const bundleVersion of ["1038", "1039.0", input.buildNumber, undefined]) {
      assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
        bundleVersion, bundleShortVersion: "0.1.31" }), /reviewed production allocation/u);
    }
    assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({ ...input,
      bundleVersion: "1039", bundleShortVersion: "0.1.30" }), /reviewed production allocation/u);
  }
  assert.equal(resolveSignedMacOSBundleVersion("9999.99.99", "stable"), null);
});

test("032 advances both production Mac bundles with independent provenance", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.31", "stable"), "1039");
  assert.equal(compareAppleMacOSBundleVersions("1039", "1040"), -1);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    const input = { target, version: "0.1.32", buildNumber: "2026121101" };
    assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1040");
    assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1040", bundleShortVersion: "0.1.32",
    }), { bundleVersion: "1040", bundleShortVersion: "0.1.32" });
    for (const bundleVersion of [undefined, "1039", "1040.0", input.buildNumber]) {
      assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion, bundleShortVersion: "0.1.32",
      }), /reviewed production allocation/u);
    }
    assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1040", bundleShortVersion: "0.1.31",
    }), /reviewed production allocation/u);
  }
});

test("033 advances both production Mac bundles with independent provenance", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.32", "stable"), "1040");
  assert.equal(compareAppleMacOSBundleVersions("1040", "1041"), -1);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    const input = { target, version: "0.1.33", buildNumber: "2026122001" };
    assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1041");
    assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1041", bundleShortVersion: "0.1.33",
    }), { bundleVersion: "1041", bundleShortVersion: "0.1.33" });
    for (const bundleVersion of [undefined, "1040", "1041.0", input.buildNumber]) {
      assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion, bundleShortVersion: "0.1.33",
      }), /reviewed production allocation/u);
    }
    assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1041", bundleShortVersion: "0.1.32",
    }), /reviewed production allocation/u);
  }
});

test("034 advances both production Mac bundles with independent provenance", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.33", "stable"), "1041");
  assert.equal(compareAppleMacOSBundleVersions("1041", "1042"), -1);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    const input = { target, version: "0.1.34", buildNumber: "2026122101" };
    assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1042");
    assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1042", bundleShortVersion: "0.1.34",
    }), { bundleVersion: "1042", bundleShortVersion: "0.1.34" });
    for (const bundleVersion of [undefined, "1041", "1042.0", input.buildNumber]) {
      assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion, bundleShortVersion: "0.1.34",
      }), /reviewed production allocation/u);
    }
    assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1042", bundleShortVersion: "0.1.33",
    }), /reviewed production allocation/u);
  }
});

test("035 advances both production Mac bundles with independent provenance", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.34", "stable"), "1042");
  assert.equal(compareAppleMacOSBundleVersions("1042", "1043"), -1);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    const input = { target, version: "0.1.35", buildNumber: "2026122701" };
    assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1043");
    assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1043", bundleShortVersion: "0.1.35",
    }), { bundleVersion: "1043", bundleShortVersion: "0.1.35" });
    for (const bundleVersion of [undefined, "1042", "1043.0", input.buildNumber]) {
      assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion, bundleShortVersion: "0.1.35",
      }), /reviewed production allocation/u);
    }
    assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1043", bundleShortVersion: "0.1.34",
    }), /reviewed production allocation/u);
  }
});

test("036 advances both production Mac bundles with independent provenance", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.35", "stable"), "1043");
  assert.equal(compareAppleMacOSBundleVersions("1043", "1044"), -1);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    const input = { target, version: "0.1.36", buildNumber: "2026122801" };
    assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1044");
    assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1044", bundleShortVersion: "0.1.36",
    }), { bundleVersion: "1044", bundleShortVersion: "0.1.36" });
    for (const bundleVersion of [undefined, "1042", "1043", "1044.0", input.buildNumber]) {
      assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion, bundleShortVersion: "0.1.36",
      }), /reviewed production allocation/u);
    }
    assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1044", bundleShortVersion: "0.1.35",
    }), /reviewed production allocation/u);
  }
});

test("037 advances both production Mac bundles with independent provenance", () => {
  assert.equal(resolveSignedMacOSBundleVersion("0.1.36", "stable"), "1044");
  assert.equal(compareAppleMacOSBundleVersions("1044", "1045"), -1);
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    const input = { target, version: "0.1.37", buildNumber: "2026123001" };
    assert.equal(POLICY.productionElectronBuildVersionForTarget(input), "1045");
    assert.deepEqual(POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1045", bundleShortVersion: "0.1.37",
    }), { bundleVersion: "1045", bundleShortVersion: "0.1.37" });
    for (const bundleVersion of [undefined, "1042", "1043", "1044", "1045.0", input.buildNumber]) {
      assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
        ...input, bundleVersion, bundleShortVersion: "0.1.37",
      }), /reviewed production allocation/u);
    }
    assert.throws(() => POLICY.assertProductionElectronMacOSBundleMetadata({
      ...input, bundleVersion: "1045", bundleShortVersion: "0.1.36",
    }), /reviewed production allocation/u);
  }
});

test("historical Electron receipts keep their frozen bundle ordering without allocating future stable releases", () => {
  for (const version of ["0.1.19", "0.1.20", REHEARSAL_CURRENT_VERSION]) {
    assert.equal(POLICY.productionElectronBuildVersionForTarget({
      target: "darwin-arm64", version, buildNumber: "2026091104",
    }), "2026091104");
  }
  assert.equal(resolveSignedMacOSBundleVersion("0.1.19", "stable"), null);
  assert.equal(resolveSignedMacOSBundleVersion("0.1.20", "stable"), null);
  assert.equal(resolveSignedMacOSBundleVersion("9999.99.99", "stable"), null);
});

test("the updater uses the pinned SemVer implementation for stable and prerelease ordering", async () => {
  const { AppUpdater } = require("electron-updater/out/AppUpdater");
  const updaterRequire = createRequire(require.resolve("electron-updater/package.json"));
  const updaterSemver = updaterRequire("semver");
  assert.equal(updaterRequire("semver/package.json").version, ELECTRON_UPDATER_RUNTIME_PACKAGE_PINS.semver.version);
  const available = (current, version) => AppUpdater.prototype.isUpdateAvailable.call({
    currentVersion: updaterSemver.parse(current),
    allowDowngrade: false,
    isUpdateSupported: async () => true,
    isUserWithinRollout: async () => true,
  }, { version });
  assert.equal(await available("0.1.20", "0.1.21"), true);
  assert.equal(await available("0.1.21", "0.1.21+build.2"), false);
  assert.equal(await available("0.1.21", "0.1.20"), false);
  assert.equal(await available("0.1.21-rc.2", "0.1.21-rc.10"), true);
  assert.equal(await available("0.1.21-rc.10", "0.1.21"), true);
  assert.equal(await available("0.1.21", "0.1.21-rc.10"), false);
  await assert.rejects(available("0.1.21", "invalid"), { code: "ERR_UPDATER_INVALID_VERSION" });
});

async function withTemporaryDirectory(run) {
  const root = await mkdtemp(join(tmpdir(), "tibotattle-electron-production-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function assertStagedHandoverCompanionReady({ output, root }) {
  const syntheticRoot = join(root, "synthetic-companion");
  await mkdir(syntheticRoot, { recursive: true });
  const companionModule = pathToFileURL(join(output, "apps", "local", "server.js")).href;
  // Invoke the staged composition root directly so this is an import and
  // readiness regression, independent of the test runner's argv semantics.
  const launcher = [
    `import { startLocalCompanionServer } from ${JSON.stringify(companionModule)};`,
    "const app = await startLocalCompanionServer({ host: '127.0.0.1', port: 0 });",
    "process.stdout.write(`USAGE_MONITOR_READY http://${app.host}:${app.port}/\\n`);",
    "process.once('SIGTERM', () => { void app.close().then(() => process.exit(0), () => process.exit(1)); });",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", launcher], {
    cwd: output,
    env: {
      CLAUDE_CONFIG_DIR: join(syntheticRoot, "claude"),
      CLAUDE_PROJECT_DIR: join(syntheticRoot, "project"),
      CODEX_HOME: join(syntheticRoot, "codex"),
      HOME: join(syntheticRoot, "home"),
      PATH: process.env.PATH ?? "",
      USAGE_MONITOR_ACCOUNTING_SOURCE_MODE: "unified",
      USAGE_MONITOR_PORT: "0",
      USAGE_MONITOR_STATE_ROOT: join(syntheticRoot, "state"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolveReady, rejectReady) => {
    let ready = false;
    let failure = null;
    let outputBytes = 0;
    let stdout = "";
    let stderr = "";
    const failureCategory = () => (
      /Invalid app-usagemonitor release metadata/u.test(stderr)
        ? "release_metadata"
        : /Parent watchdog configuration is invalid/u.test(stderr)
          ? "parent_watchdog"
          : /listen EPERM/u.test(stderr)
            ? "loopback_listener"
            : "startup"
    );
    const requestStop = () => {
      if (!child.killed) child.kill("SIGTERM");
    };
    const fail = (error) => {
      failure ??= error;
      requestStop();
    };
    const timeout = setTimeout(() => {
      fail(new Error("staged handover companion did not become ready"));
    }, 10_000);
    const forcedExit = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 12_000);
    child.once("error", () => {
      fail(new Error("staged handover companion did not become ready"));
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 2048) stderr += chunk.slice(0, 2048 - stderr.length);
    });
    child.stdout.on("data", (chunk) => {
      outputBytes += Buffer.byteLength(chunk, "utf8");
      if (outputBytes > 512) {
        fail(new Error("staged handover companion emitted unexpected output"));
        return;
      }
      stdout += chunk;
      if (/^USAGE_MONITOR_READY http:\/\/127\.0\.0\.1:\d+\/$/mu.test(stdout)) {
        ready = true;
        requestStop();
      }
    });
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      clearTimeout(forcedExit);
      if (failure !== null) {
        rejectReady(failure);
        return;
      }
      if (!ready) {
        rejectReady(new Error(`staged handover companion exited before ready: ${failureCategory()}`));
        return;
      }
      if (code !== 0 && signal !== "SIGTERM") {
        rejectReady(new Error("staged handover companion did not stop cleanly"));
        return;
      }
      resolveReady();
    });
  });
}

async function assertStagedReleaseManifestRejects({ output, root, overrides }) {
  const fixtureRoot = join(root, "release-manifest-fixture");
  const fixtureConfig = join(fixtureRoot, "config");
  await mkdir(fixtureConfig, { recursive: true });
  const packageJson = JSON.parse(await readFile(join(output, "package.json"), "utf8"));
  for (const name of [
    "electron-production-distribution.cjs",
    "product-brand.js",
    "release-manifest.js",
  ]) {
    await writeFile(join(fixtureConfig, name), await readFile(join(output, "config", name)));
  }
  await writeFile(join(fixtureRoot, "package.json"), `${JSON.stringify({
    ...packageJson,
      ...overrides,
  }, null, 2)}\n`);
  assert.throws(() => execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    "await import('./config/release-manifest.js');",
  ], {
    cwd: fixtureRoot,
    stdio: "ignore",
  }));
}

function loadProductionBuilderConfig(target, {
  rehearsal = null,
  rehearsalCurrentVersion = REHEARSAL_CURRENT_VERSION,
  rehearsalNextVersion = REHEARSAL_NEXT_VERSION,
  buildNumber = BUILD_NUMBER,
} = {}) {
  const version = rehearsal === null
    ? RELEASE_VERSION
    : rehearsal === "current"
      ? rehearsalCurrentVersion
      : rehearsal === "next"
        ? rehearsalNextVersion
        : "invalid";
  const source = [
    `const config = require(${JSON.stringify(BUILDER_CONFIG_PATH)});`,
    "process.stdout.write(JSON.stringify(config));",
  ].join("\n");
  return JSON.parse(execFileSync(process.execPath, ["-e", source], {
    cwd: resolve("."),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      TIBOTATTLE_ELECTRON_BUILD_NUMBER: buildNumber,
      TIBOTATTLE_ELECTRON_SOURCE_REVISION: SOURCE_REVISION,
      TIBOTATTLE_ELECTRON_TARGET: target,
      TIBOTATTLE_ELECTRON_VERSION: version,
      ...(rehearsal === null ? {} : {
        TIBOTATTLE_ELECTRON_REHEARSAL_CANDIDATE: rehearsal,
        TIBOTATTLE_ELECTRON_REHEARSAL_CURRENT_VERSION: rehearsalCurrentVersion,
        TIBOTATTLE_ELECTRON_REHEARSAL_NEXT_VERSION: rehearsalNextVersion,
      }),
    },
  }));
}

function loadSignedStagingBuilderConfig({
  expectedTestUID = "501",
  expectedTestUsername = "ci-runner",
} = {}) {
  const source = [
    `const config = require(${JSON.stringify(BUILDER_CONFIG_PATH)});`,
    "process.stdout.write(JSON.stringify(config));",
  ].join("\n");
  return JSON.parse(execFileSync(process.execPath, ["-e", source], {
    cwd: resolve("."),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      TIBOTATTLE_ELECTRON_ACCOUNTLESS_SIGNED_STAGING_REHEARSAL: "rehearsal-v1",
      TIBOTATTLE_ELECTRON_BUILD_NUMBER: BUILD_NUMBER,
      TIBOTATTLE_ELECTRON_SIGNED_STAGING_EXPECTED_TEST_UID: expectedTestUID,
      TIBOTATTLE_ELECTRON_SIGNED_STAGING_EXPECTED_TEST_USERNAME: expectedTestUsername,
      TIBOTATTLE_ELECTRON_SOURCE_REVISION: SOURCE_REVISION,
      TIBOTATTLE_ELECTRON_TARGET: "darwin-arm64",
      TIBOTATTLE_ELECTRON_VERSION: RELEASE_VERSION,
    },
  }));
}

function loadDevelopmentBuilderConfig(target) {
  const source = [
    `const config = require(${JSON.stringify(DEVELOPMENT_BUILDER_CONFIG_PATH)});`,
    "process.stdout.write(JSON.stringify(config));",
  ].join("\n");
  return JSON.parse(execFileSync(process.execPath, ["-e", source], {
    cwd: resolve("."),
    encoding: "utf8",
    env: {
      ...process.env,
      TIBOTATTLE_ELECTRON_TARGET: target,
    },
  }));
}

function assertWindowsResourceVersion(version) {
  const components = version.split(".");
  assert.equal(components.length, 4);
  for (const component of components) {
    assert.match(component, /^(?:0|[1-9][0-9]*)$/u);
    assert.ok(Number(component) <= Number(POLICY.WINDOWS_FILE_VERSION_COMPONENT_LIMIT));
  }
}

test("closed production policy declares exactly four final targets with fixed HTTPS feeds", () => {
  assert.equal(POLICY.PRODUCTION_ELECTRON_APP_ID, "com.usagemonitor.local");
  assert.equal(POLICY.PRODUCTION_ELECTRON_CHANNEL, "stable");
  assert.equal(POLICY.PRODUCTION_ELECTRON_CONTRIBUTION_POLICY, "accountless-opt-out-v1");
  assert.deepEqual(POLICY.PRODUCTION_ELECTRON_MACOS_KEYCHAIN_ADAPTER_RESOURCE_RELATIVE_PATH,
    ["native", "macos-keychain.node"]);
  assert.deepEqual(Object.keys(POLICY.PRODUCTION_ELECTRON_TARGETS).sort(), [
    "darwin-arm64",
    "darwin-x64",
    "linux-x64",
    "win32-x64",
  ]);
  for (const [target, spec] of Object.entries(POLICY.PRODUCTION_ELECTRON_TARGETS)) {
    const feed = new URL(spec.feedURL);
    assert.equal(feed.protocol, "https:", target);
    assert.equal(feed.username, "", target);
    assert.equal(feed.password, "", target);
    assert.equal(feed.search, "", target);
    assert.equal(feed.hash, "", target);
    assert.equal(feed.pathname, `/electron/stable/${target}`, target);
  }
});

test("native-to-Electron rehearsal accepts only an ordered macOS prerelease pair on its fixed feed", () => {
  const pair = POLICY.productionElectronNativeToElectronHandoverRehearsalPair({
    currentVersion: REHEARSAL_CURRENT_VERSION,
    nextVersion: REHEARSAL_NEXT_VERSION,
    minimumVersion: RELEASE_VERSION,
  });
  assert.deepEqual(pair, {
    currentVersion: REHEARSAL_CURRENT_VERSION,
    nextVersion: REHEARSAL_NEXT_VERSION,
  });
  assert.equal(semver.valid(REHEARSAL_CURRENT_VERSION), REHEARSAL_CURRENT_VERSION);
  assert.equal(semver.valid(REHEARSAL_NEXT_VERSION), REHEARSAL_NEXT_VERSION);
  assert.equal(semver.gt(REHEARSAL_NEXT_VERSION, REHEARSAL_CURRENT_VERSION), true);
  assert.equal(POLICY.productionElectronNativeToElectronHandoverRehearsalPair({
    currentVersion: REHEARSAL_NEXT_VERSION,
    nextVersion: REHEARSAL_CURRENT_VERSION,
    minimumVersion: RELEASE_VERSION,
  }), null);
  assert.equal(POLICY.productionElectronNativeToElectronHandoverRehearsalPair({
    currentVersion: "0.1.19-native-to-electron-handover.1",
    nextVersion: "0.1.20-native-to-electron-handover.2",
    minimumVersion: RELEASE_VERSION,
  }), null);
  assert.equal(POLICY.productionElectronNativeToElectronHandoverRehearsalPair({
    currentVersion: "0.1.18-native-to-electron-handover.1",
    nextVersion: "0.1.18-native-to-electron-handover.2",
    minimumVersion: RELEASE_VERSION,
  }), null);

  for (const [candidate, version] of Object.entries({
    current: REHEARSAL_CURRENT_VERSION,
    next: REHEARSAL_NEXT_VERSION,
  })) {
    const selected = POLICY.productionElectronDistributionForTarget({
      target: "darwin-arm64",
      rehearsal: candidate,
      rehearsalCurrentVersion: REHEARSAL_CURRENT_VERSION,
      rehearsalNextVersion: REHEARSAL_NEXT_VERSION,
      minimumRehearsalVersion: RELEASE_VERSION,
      feedURL: "https://untrusted.example.invalid/feed",
    });
    assert.equal(selected.semanticVersion, version, candidate);
    assert.equal(selected.channel,
      "native-to-electron-handover-rehearsal-v1", candidate);
    assert.equal(selected.contributionPolicy,
      "disabled-for-native-to-electron-handover-rehearsal-v1", candidate);
    assert.equal(selected.schemaVersion,
      "tibotattle-electron-handover-rehearsal-v1", candidate);
    assert.equal(selected.feedURL,
      "https://updates.tibotattle.com/electron/rehearsal/native-to-electron-handover-v1/darwin-arm64",
      candidate);
    assert.deepEqual(POLICY.productionElectronStagingPathSegments({
      target: "darwin-arm64",
      rehearsal: candidate,
      rehearsalCurrentVersion: REHEARSAL_CURRENT_VERSION,
      rehearsalNextVersion: REHEARSAL_NEXT_VERSION,
      minimumRehearsalVersion: RELEASE_VERSION,
    }), [
      "electron-production",
      "rehearsal",
      "native-to-electron-handover-v1",
      candidate,
      "darwin-arm64",
    ], candidate);
  }
  assert.equal(POLICY.productionElectronDistributionForTarget({
    target: "win32-x64",
    rehearsal: "current",
    rehearsalCurrentVersion: REHEARSAL_CURRENT_VERSION,
    rehearsalNextVersion: REHEARSAL_NEXT_VERSION,
    minimumRehearsalVersion: RELEASE_VERSION,
  }), null);
  const intel = POLICY.productionElectronDistributionForTarget({
    target: "darwin-x64",
    rehearsal: "current",
    rehearsalCurrentVersion: REHEARSAL_CURRENT_VERSION,
    rehearsalNextVersion: REHEARSAL_NEXT_VERSION,
    minimumRehearsalVersion: RELEASE_VERSION,
  });
  assert.equal(intel.semanticVersion, REHEARSAL_CURRENT_VERSION);
  assert.equal(intel.feedURL,
    "https://updates.tibotattle.com/electron/rehearsal/native-to-electron-handover-v1/darwin-x64");
  assert.deepEqual(POLICY.productionElectronStagingPathSegments({
    target: "darwin-x64",
    rehearsal: "current",
    rehearsalCurrentVersion: REHEARSAL_CURRENT_VERSION,
    rehearsalNextVersion: REHEARSAL_NEXT_VERSION,
    minimumRehearsalVersion: RELEASE_VERSION,
  }), [
    "electron-production",
    "rehearsal",
    "native-to-electron-handover-v1",
    "current",
    "darwin-x64",
  ]);
  assert.equal(POLICY.productionElectronMacOSBundleShortVersionForTarget({
    target: "darwin-arm64",
    version: REHEARSAL_CURRENT_VERSION,
  }), REHEARSAL_VERSION_CORE);
  assert.throws(() => POLICY.productionElectronMacOSBundleShortVersionForTarget({
    target: "darwin-arm64",
    version: "0.1.19-preview.1",
  }), /reviewed/u);
  assert.throws(() => POLICY.productionElectronBuildVersionForTarget({
    target: "darwin-arm64",
    version: "0.1.19-preview.1",
    buildNumber: "2026090701",
  }), /required/u);
});

test("production builder source config binds app identity, target-specific build versions, feed and artifacts", () => {
  for (const [target, spec] of Object.entries(POLICY.PRODUCTION_ELECTRON_TARGETS)) {
    const config = loadProductionBuilderConfig(target);
    assert.equal(config.appId, POLICY.PRODUCTION_ELECTRON_APP_ID, target);
    assert.equal(config.productName, "TiboTattle", target);
    assert.equal(config.buildNumber, BUILD_NUMBER, target);
    assert.equal(config.buildVersion, POLICY.productionElectronBuildVersionForTarget({
      target, version: RELEASE_VERSION, buildNumber: BUILD_NUMBER,
    }), target);
    assert.equal(config.extraMetadata.version, RELEASE_VERSION, target);
    assert.equal(Object.hasOwn(config.extraMetadata, "tibotattleSourceReleaseVersion"), false,
      target);
    assert.deepEqual(config.extraMetadata.tibotattleDistribution,
      createProductionDistributionMetadata({ buildNumber: BUILD_NUMBER, sourceRevision: SOURCE_REVISION, target }), target);
    assert.deepEqual(config.publish, [{ provider: "generic", url: spec.feedURL }], target);
    assert.equal(config.forceCodeSigning, true, target);
    assert.match(config.directories.app, new RegExp(`electron-production[\\\\/]${target}[\\\\/]app$`, "u"), target);
    assert.match(config.directories.output, new RegExp(`electron-production[\\\\/]${target}[\\\\/]artifacts$`, "u"), target);
    if (target.startsWith("darwin-")) {
      assert.equal(config.mac.bundleShortVersion, RELEASE_VERSION, target);
      assert.equal(config.mac.bundleVersion, config.buildVersion, target);
      assert.equal(config.mac.minimumSystemVersion, "14.0", target);
      assert.deepEqual(config.mac.extendInfo, {
        SUPublicEDKey: POLICY.PRODUCTION_ELECTRON_NATIVE_SPARKLE_PUBLIC_ED_KEY,
      }, target);
      POLICY.assertProductionElectronMacOSIncomingUpgradeMetadata({
        target, publicEDKey: config.mac.extendInfo.SUPublicEDKey,
      });
      assert.equal(config.mac.sign, "./scripts/electron-macos-sign-order.mjs", target);
      assert.deepEqual(config.mac.target, [
        { target: "dmg", arch: [spec.architecture] },
        { target: "zip", arch: [spec.architecture] },
      ], target);
      assert.deepEqual(config.extraFiles, [{
        from: config.extraFiles[0].from,
        to: "MacOS/TiboTattleNativeHandover",
      }], target);
      assert.match(config.extraFiles[0].from,
        new RegExp(`electron-production[\\\\/]${target}[\\\\/]native[\\\\/]TiboTattleNativeHandover$`, "u"), target);
      assert.deepEqual(config.extraResources, [{
        from: config.extraResources[0].from,
        to: "native/macos-keychain.node",
      }], target);
      assert.match(config.extraResources[0].from,
        new RegExp(`electron-production[\\\\/]${target}[\\\\/]native[\\\\/]macos-keychain\\.node$`, "u"), target);
    } else if (target === "win32-x64") {
      assert.doesNotMatch(JSON.stringify(config), /SUPublicEDKey|SUFeedURL/u);
      assert.deepEqual(config.win.target, [{ target: "nsis", arch: ["x64"] }]);
      assert.equal(config.win.verifyUpdateCodeSignature, true);
      assert.equal(config.win.signExecutable, true);
      assert.equal(config.win.signAndEditExecutable, true);
      assert.equal(config.extraMetadata.shortVersion, config.buildVersion);
      assert.equal(config.extraMetadata.shortVersionWindows, config.buildVersion);
      assertWindowsResourceVersion(config.buildVersion);
    } else {
      assert.doesNotMatch(JSON.stringify(config), /SUPublicEDKey|SUFeedURL/u);
      assert.deepEqual(config.linux.target, [{ target: "AppImage", arch: ["x64"] }]);
      assert.deepEqual(config.linux.executableArgs, []);
      assert.equal(Object.hasOwn(config.extraMetadata, "shortVersion"), false);
    }
  }
});

test("pinned macOS packager writes the configured supported system floor into Info.plist", () => {
  const macPackagerSource = readFileSync(
    ELECTRON_BUILDER_REQUIRE.resolve("app-builder-lib/out/macPackager"), "utf8",
  );
  assert.match(macPackagerSource,
    /const minimumSystemVersion = this\.platformSpecificBuildOptions\.minimumSystemVersion/u);
  assert.match(macPackagerSource,
    /appPlist\.LSMinimumSystemVersion = minimumSystemVersion/u);
});

test("production macOS builder resolves the isolated signing-order hook before signing", async () => {
  const config = loadProductionBuilderConfig("darwin-arm64");
  const { resolveFunction } = ELECTRON_BUILDER_REQUIRE("app-builder-lib/out/util/resolve");
  const appBuilderRequire = createRequire(ELECTRON_BUILDER_REQUIRE.resolve("app-builder-lib/package.json"));
  const osxSignRequire = createRequire(appBuilderRequire.resolve("@electron/osx-sign/package.json"));
  assert.equal(ELECTRON_BUILDER_REQUIRE("./package.json").version, "26.15.7");
  assert.equal(appBuilderRequire("./package.json").version, "26.15.7");
  assert.equal(osxSignRequire("./package.json").version, "1.3.3");
  const hook = await resolveFunction("module", config.mac.sign, "sign", resolve("."));
  assert.equal(typeof hook, "function");
  await assert.rejects(
    () => hook({ app: "/synthetic/not-a-bundle" }),
    (error) => error?.code === "ELECTRON_MACOS_SIGN_ORDER_INPUT_INVALID",
  );
});

test("rehearsal builder config binds semantic updater versions to numeric macOS plist fields", () => {
  const macPackagerSource = readFileSync(
    ELECTRON_BUILDER_REQUIRE.resolve("app-builder-lib/out/macPackager"),
    "utf8",
  );
  assert.match(macPackagerSource,
    /CFBundleShortVersionString\s*=\s*activeOpts\.bundleShortVersion\s*\|\|\s*appInfo\.version/u);
  assert.match(macPackagerSource,
    /CFBundleVersion\s*=\s*activeOpts\.bundleVersion\s*\|\|\s*appInfo\.buildVersion/u);

  for (const [candidate, version, buildNumber] of [
    ["current", REHEARSAL_CURRENT_VERSION, "2026090701"],
    ["next", REHEARSAL_NEXT_VERSION, "2026090702"],
  ]) {
    const config = loadProductionBuilderConfig("darwin-arm64", {
      rehearsal: candidate,
      buildNumber,
    });
    const metadata = createProductionDistributionMetadata({
      buildNumber,
      rehearsal: candidate,
      rehearsalCurrentVersion: REHEARSAL_CURRENT_VERSION,
      rehearsalNextVersion: REHEARSAL_NEXT_VERSION,
      sourceRevision: SOURCE_REVISION,
      target: "darwin-arm64",
    });
    assert.equal(config.extraMetadata.version, version, candidate);
    assert.equal(config.extraMetadata.tibotattleSourceReleaseVersion, RELEASE_VERSION, candidate);
    assert.deepEqual(config.extraMetadata.tibotattleDistribution, metadata, candidate);
    assert.equal(config.mac.bundleShortVersion, REHEARSAL_VERSION_CORE, candidate);
    assert.equal(config.mac.bundleVersion, buildNumber, candidate);
    assert.equal(config.mac.extendInfo, undefined, candidate);
    assert.equal(config.buildVersion, buildNumber, candidate);
    assert.deepEqual(config.publish, [{
      provider: "generic",
      url: "https://updates.tibotattle.com/electron/rehearsal/native-to-electron-handover-v1/darwin-arm64",
    }], candidate);
    assert.match(config.directories.app,
      new RegExp(`electron-production[\\\\/]rehearsal[\\\\/]native-to-electron-handover-v1[\\\\/]${candidate}[\\\\/]darwin-arm64[\\\\/]app$`, "u"),
      candidate);
    const appInfo = new AppInfo({
      config: { buildNumber: config.buildNumber, buildVersion: config.buildVersion },
      metadata: { ...config.extraMetadata },
    });
    assert.equal(appInfo.version, version, candidate);
    assert.equal(semver.prerelease(appInfo.version)?.at(-1), candidate === "current" ? 1 : 2,
      candidate);
  }
  assert.throws(() => loadProductionBuilderConfig("win32-x64", { rehearsal: "current" }), /invalid/u);
  assert.throws(() => loadProductionBuilderConfig("darwin-arm64", {
    rehearsal: "current",
    rehearsalCurrentVersion: "0.1.19-preview.1",
  }), /invalid/u);
});

test("development builder retains the adapter contract but excludes the production native resource", () => {
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    const config = loadDevelopmentBuilderConfig(target);
    const filter = config.files[0].filter;
    assert.ok(filter.includes("native/macos-keychain/contract.js"), target);
    assert.equal(filter.includes("native/macos-keychain.node"), false, target);
    assert.equal(Object.hasOwn(config, "extraResources"), false, target);
    assert.doesNotMatch(JSON.stringify(config), /SUPublicEDKey|SUFeedURL/u, target);
  }
});

test("Linux development and production configs preserve the same physical credential pair", () => {
  const pair = [
    "native/linux-credential-mutex/build/qualification/linux_credential_mutex.node",
    "native/linux-credential-mutex/build/qualification/linux_credential_mutex.node.manifest.json",
  ];
  for (const config of [loadDevelopmentBuilderConfig("linux-x64"), loadProductionBuilderConfig("linux-x64")]) {
    for (const path of pair) assert.ok(config.files[0].filter.includes(path));
    assert.deepEqual(config.asarUnpack, [
      "node_modules/@github/keytar/prebuilds/linux-x64/keytar.node",
      ...pair,
    ]);
  }
});

test("Windows candidate mapping is lossless, ordered, and accepted by the pinned builder resource path", () => {
  const candidates = ["1", "65535", "65536", BUILD_NUMBER, "9999999999"];
  let previous = -1n;
  for (const candidate of candidates) {
    const mapped = POLICY.productionElectronWindowsFileVersion(candidate);
    assertWindowsResourceVersion(mapped);
    const restored = mapped.split(".").reduce(
      (value, component) => value * 65_536n + BigInt(component),
      0n,
    );
    assert.equal(restored, BigInt(candidate));
    assert.ok(restored > previous);
    previous = restored;
  }
  assert.equal(POLICY.productionElectronWindowsFileVersion(BUILD_NUMBER), "0.0.309.10282");
  assert.equal(POLICY.productionElectronBuildVersionForTarget({
    target: "darwin-arm64", version: RELEASE_VERSION, buildNumber: BUILD_NUMBER,
  }), resolveSignedMacOSBundleVersion(RELEASE_VERSION, "stable"));

  const config = loadProductionBuilderConfig("win32-x64");
  const appInfo = new AppInfo({
    config: { buildNumber: config.buildNumber, buildVersion: config.buildVersion },
    metadata: { ...config.extraMetadata },
  });
  assert.equal(appInfo.buildVersion, config.buildVersion);
  assert.equal(appInfo.shortVersion, config.buildVersion);
  assert.equal(appInfo.shortVersionWindows, config.buildVersion);
  const winPackagerSource = readFileSync(
    ELECTRON_BUILDER_REQUIRE.resolve("app-builder-lib/out/winPackager"),
    "utf8",
  );
  assert.match(winPackagerSource,
    /fileVersion:\s*appInfo\.shortVersion\s*\|\|\s*appInfo\.buildVersion/u);
  assert.match(winPackagerSource,
    /productVersion:\s*appInfo\.shortVersionWindows\s*\|\|\s*appInfo\.getVersionInWeirdWindowsForm\(\)/u);
});

test("production source candidate requires an explicit numeric build number and remains non-publishing", () => {
  const options = parseProductionCandidateArguments([
    "--target", "darwin-arm64",
    "--source-revision", SOURCE_REVISION,
    "--build-number", BUILD_NUMBER,
  ]);
  const plan = productionElectronCandidatePlan(options);
  assert.equal(plan.buildNumber, BUILD_NUMBER);
  assert.equal(plan.version, RELEASE_VERSION);
  assert.deepEqual(plan.builderArguments, ["--mac", "dmg", "zip", "--arm64", "--publish", "never"]);
  assert.deepEqual(plan.nativeHandoverHelper, {
    architecture: "arm64",
    packagedPath: "Contents/MacOS/TiboTattleNativeHandover",
    signed: false,
    sourcePath: ".release-build/electron-production/darwin-arm64/native/TiboTattleNativeHandover",
  });
  assert.deepEqual(plan.nativeMacOSKeychainAdapter, {
    architecture: "arm64",
    packagedPath: "Contents/Resources/native/macos-keychain.node",
    signed: false,
    sourcePath: ".release-build/electron-production/darwin-arm64/native/macos-keychain.node",
  });
  assert.equal(plan.signingPerformed, false);
  assert.equal(plan.publishingPerformed, false);
  assert.throws(() => parseProductionCandidateArguments([
    "--target", "darwin-arm64", "--source-revision", SOURCE_REVISION, "--build-number", "0",
  ]), (error) => error?.code === "ELECTRON_PRODUCTION_ARGUMENT_INVALID");
  assert.throws(() => parseProductionCandidateArguments([
    "--target", "darwin-arm64", "--source-revision", SOURCE_REVISION,
  ]), (error) => error?.code === "ELECTRON_PRODUCTION_ARGUMENT_INVALID");
  assert.throws(() => parseProductionCandidateArguments([
    "--target", "darwin-arm64", "--source-revision", SOURCE_REVISION,
    "--build-number", "10000000000",
  ]), (error) => error?.code === "ELECTRON_PRODUCTION_ARGUMENT_INVALID");
});

test("production and handover plans retain the closed finalization receipt shape", () => {
  for (const target of ["darwin-arm64", "darwin-x64", "win32-x64", "linux-x64"]) {
    const plan = productionElectronCandidatePlan({ target, sourceRevision: SOURCE_REVISION, buildNumber: BUILD_NUMBER });
    assert.equal(Object.hasOwn(plan, "packagingProfile"), false, target);
    assert.equal(Object.hasOwn(plan, "accountlessSignedStagingRehearsal"), false, target);
  }
  for (const target of ["darwin-arm64", "darwin-x64"]) {
    for (const rehearsal of ["current", "next"]) {
      const plan = productionElectronCandidatePlan({ target, sourceRevision: SOURCE_REVISION, buildNumber: BUILD_NUMBER,
        rehearsal, rehearsalCurrentVersion: REHEARSAL_CURRENT_VERSION, rehearsalNextVersion: REHEARSAL_NEXT_VERSION });
      assert.equal(Object.hasOwn(plan, "packagingProfile"), false, `${target} ${rehearsal}`);
    }
  }
});

test("signed staging source binds the hosted macOS account and disables the updater", () => {
  const options = parseProductionCandidateArguments([
    "--target", "darwin-arm64",
    "--source-revision", SOURCE_REVISION,
    "--build-number", BUILD_NUMBER,
    "--accountless-signed-staging-rehearsal",
    "--signed-staging-expected-test-uid", "501",
    "--signed-staging-expected-test-username", "ci-runner",
  ]);
  const plan = productionElectronCandidatePlan(options);
  assert.equal(plan.packagingProfile, "accountless-signed-staging-rehearsal");
  assert.equal(plan.updateFeed, undefined);
  assert.equal(plan.updaterEnabled, false);
  assert.equal(plan.signingRequired, true);
  assert.equal(plan.stagingDirectory,
    ".release-build/electron-production/rehearsal/accountless-signed-staging-rehearsal-v1/darwin-arm64/app");
  assert.deepEqual(plan.accountlessSignedStagingRehearsal, {
    executionProfile: "github-hosted-macos-arm64-v1",
    expectedTestUID: 501,
    expectedTestUsername: "ci-runner",
    id: "accountless-signed-staging-rehearsal-v1",
    origin: DEPLOYMENT_ENDPOINTS.staging.origin,
    updater: "disabled",
  });
  assert.deepEqual(plan.builderEnvironment, {
    TIBOTATTLE_ELECTRON_ACCOUNTLESS_SIGNED_STAGING_REHEARSAL: "rehearsal-v1",
    TIBOTATTLE_ELECTRON_BUILD_NUMBER: BUILD_NUMBER,
    TIBOTATTLE_ELECTRON_SIGNED_STAGING_EXPECTED_TEST_UID: "501",
    TIBOTATTLE_ELECTRON_SIGNED_STAGING_EXPECTED_TEST_USERNAME: "ci-runner",
    TIBOTATTLE_ELECTRON_SOURCE_REVISION: SOURCE_REVISION,
    TIBOTATTLE_ELECTRON_TARGET: "darwin-arm64",
    TIBOTATTLE_ELECTRON_VERSION: RELEASE_VERSION,
  });
  const config = loadSignedStagingBuilderConfig();
  assert.equal(config.appId, POLICY.PRODUCTION_ELECTRON_APP_ID);
  assert.equal(config.forceCodeSigning, true);
  assert.equal(config.publish, undefined);
  assert.equal(config.mac.extendInfo, undefined);
  assert.equal(Object.hasOwn(config.extraMetadata, "tibotattleDistribution"), false);
  assert.equal(config.directories.app, resolve(plan.stagingDirectory));
  assert.throws(() => loadSignedStagingBuilderConfig({ expectedTestUsername: "ci runner" }));
  for (const argv of [
    ["--target", "darwin-arm64", "--source-revision", SOURCE_REVISION,
      "--build-number", BUILD_NUMBER, "--accountless-signed-staging-rehearsal",
      "--signed-staging-expected-test-uid", "501"],
    ["--target", "darwin-arm64", "--source-revision", SOURCE_REVISION,
      "--build-number", BUILD_NUMBER, "--accountless-signed-staging-rehearsal",
      "--signed-staging-expected-test-username", "ci-runner"],
    ["--target", "darwin-x64", "--source-revision", SOURCE_REVISION,
      "--build-number", BUILD_NUMBER, "--accountless-signed-staging-rehearsal",
      "--signed-staging-expected-test-uid", "501",
      "--signed-staging-expected-test-username", "ci-runner"],
    ["--target", "darwin-arm64", "--source-revision", SOURCE_REVISION,
      "--build-number", BUILD_NUMBER,
      "--signed-staging-expected-test-uid", "501"],
  ]) {
    assert.throws(() => parseProductionCandidateArguments(argv),
      (error) => error?.code === "ELECTRON_PRODUCTION_ARGUMENT_INVALID");
  }
});

test("rehearsal plans prepare two isolated source candidates without allocating a stable release", () => {
  const createPlan = (candidate, buildNumber) => productionElectronCandidatePlan(
    parseProductionCandidateArguments([
      "--target", "darwin-arm64",
      "--source-revision", SOURCE_REVISION,
      "--build-number", buildNumber,
      "--rehearsal-candidate", candidate,
      "--rehearsal-current-version", REHEARSAL_CURRENT_VERSION,
      "--rehearsal-next-version", REHEARSAL_NEXT_VERSION,
    ]),
  );
  const current = createPlan("current", "2026090701");
  const next = createPlan("next", "2026090702");
  for (const [candidate, plan, version, buildNumber] of [
    ["current", current, REHEARSAL_CURRENT_VERSION, "2026090701"],
    ["next", next, REHEARSAL_NEXT_VERSION, "2026090702"],
  ]) {
    assert.equal(plan.version, version, candidate);
    assert.equal(plan.updateFeed,
      "https://updates.tibotattle.com/electron/rehearsal/native-to-electron-handover-v1/darwin-arm64",
      candidate);
    assert.equal(plan.stagingDirectory,
      `.release-build/electron-production/rehearsal/native-to-electron-handover-v1/${candidate}/darwin-arm64/app`,
      candidate);
    assert.equal(plan.artifactDirectory,
      `.release-build/electron-production/rehearsal/native-to-electron-handover-v1/${candidate}/darwin-arm64/artifacts`,
      candidate);
    assert.deepEqual(plan.rehearsal, {
      candidate,
      currentVersion: REHEARSAL_CURRENT_VERSION,
      id: "native-to-electron-handover-v1",
      nextVersion: REHEARSAL_NEXT_VERSION,
      releaseStatus: "not_released",
      hostedUploads: "disabled",
    }, candidate);
    assert.deepEqual(plan.builderEnvironment, {
      TIBOTATTLE_ELECTRON_BUILD_NUMBER: buildNumber,
      TIBOTATTLE_ELECTRON_SOURCE_REVISION: SOURCE_REVISION,
      TIBOTATTLE_ELECTRON_TARGET: "darwin-arm64",
      TIBOTATTLE_ELECTRON_VERSION: version,
      TIBOTATTLE_ELECTRON_REHEARSAL_CANDIDATE: candidate,
      TIBOTATTLE_ELECTRON_REHEARSAL_CURRENT_VERSION: REHEARSAL_CURRENT_VERSION,
      TIBOTATTLE_ELECTRON_REHEARSAL_NEXT_VERSION: REHEARSAL_NEXT_VERSION,
    }, candidate);
    assert.equal(plan.signingPerformed, false, candidate);
    assert.equal(plan.publishingPerformed, false, candidate);
    assert.deepEqual(plan.builderArguments,
      ["--mac", "dmg", "zip", "--arm64", "--publish", "never"], candidate);
  }
  assert.notEqual(current.stagingDirectory, next.stagingDirectory);
  assert.notEqual(current.artifactDirectory, next.artifactDirectory);
  assert.throws(() => parseProductionCandidateArguments([
    "--target", "darwin-arm64",
    "--source-revision", SOURCE_REVISION,
    "--build-number", "2026090701",
    "--rehearsal-candidate", "current",
  ]), (error) => error?.code === "ELECTRON_PRODUCTION_ARGUMENT_INVALID");
  assert.throws(() => parseProductionCandidateArguments([
    "--target", "win32-x64",
    "--source-revision", SOURCE_REVISION,
    "--build-number", "2026090701",
    "--rehearsal-candidate", "current",
    "--rehearsal-current-version", REHEARSAL_CURRENT_VERSION,
    "--rehearsal-next-version", REHEARSAL_NEXT_VERSION,
  ]), (error) => error?.code === "ELECTRON_PRODUCTION_ARGUMENT_INVALID");
});

test("production source plans reserve a thin adapter for both macOS architectures only", () => {
  for (const [target, spec] of Object.entries(POLICY.PRODUCTION_ELECTRON_TARGETS)) {
    const plan = productionElectronCandidatePlan({
      target,
      sourceRevision: SOURCE_REVISION,
      buildNumber: BUILD_NUMBER,
    });
    if (spec.platform === "darwin") {
      assert.deepEqual(plan.nativeMacOSKeychainAdapter, {
        architecture: spec.architecture,
        packagedPath: "Contents/Resources/native/macos-keychain.node",
        signed: false,
        sourcePath: `.release-build/electron-production/${target}/native/macos-keychain.node`,
      }, target);
    } else {
      assert.equal(plan.nativeMacOSKeychainAdapter, null, target);
    }
  }
});

test("manual production source workflow has no default candidate or finalization command", async () => {
  const workflow = await readFile(PRODUCTION_SOURCE_WORKFLOW_PATH, "utf8");
  assert.match(workflow, /^  workflow_dispatch:\n    inputs:\n      build_number:/mu);
  assert.match(workflow, /^  push:\n    branches: \[codex\/unified-desktop-accountless\]/mu);
  assert.match(workflow, /^  registration:\n    if: github\.event_name == 'push'/mu);
  assert.equal((workflow.match(/if: github\.event_name == 'workflow_dispatch'/gu) ?? []).length, 4);
  assert.match(workflow, /build_number:\n(?:.*\n){0,3}\s+required: true\n(?:.*\n){0,2}\s+type: string/mu);
  assert.doesNotMatch(workflow, /^\s+(?:pull_request|schedule):/mu);
  assert.doesNotMatch(workflow, /^\s+default:/mu);
  assert.doesNotMatch(workflow, /\belectron-builder\b/u);
  assert.doesNotMatch(workflow, /--publish\b/u);
  assert.equal((workflow.match(/test\/electron-macos-keychain-adapter\.test\.js/gu) ?? []).length, 2);
  for (const target of Object.keys(POLICY.PRODUCTION_ELECTRON_TARGETS)) {
    assert.match(workflow, new RegExp(`^  ${target}:\\n    if: github\\.event_name == 'workflow_dispatch'`, "mu"), target);
    assert.match(workflow, new RegExp(`--target ${target}`, "u"), target);
    assert.match(workflow,
      new RegExp(`electron-production-source-${target}-\\$\\{\\{ github\\.sha \\}\\}`, "u"), target);
  }
});

test("production staging carries the exact app metadata and updater closure while development cannot activate it", async () => {
  await withTemporaryDirectory(async (root) => {
    const metadata = createProductionDistributionMetadata({
      buildNumber: BUILD_NUMBER,
      sourceRevision: SOURCE_REVISION,
      target: "darwin-arm64",
    });
    const production = await buildElectronApp({
      output: join(root, "production"),
      target: "darwin-arm64",
      packagingProfile: "production",
      distributionMetadata: metadata,
    });
    const development = await buildElectronApp({
      output: join(root, "development"),
      target: "darwin-arm64",
    });
    const productionPackage = JSON.parse(await readFile(join(production.output, "package.json"), "utf8"));
    const developmentPackage = JSON.parse(await readFile(join(development.output, "package.json"), "utf8"));
    assert.deepEqual(productionPackage.tibotattleDistribution, metadata);
    assert.equal(Object.hasOwn(developmentPackage, "tibotattleDistribution"), false);
    for (const name of Object.keys(ELECTRON_UPDATER_RUNTIME_PACKAGE_PINS)) {
      const segments = name.split("/");
      const packagePath = posix.join("node_modules", ...segments, "package.json");
      assert.ok(production.manifest.files.some(({ path }) => path === packagePath), packagePath);
      assert.ok(development.manifest.files.some(({ path }) => path === packagePath), packagePath);
    }
    for (const file of ELECTRON_SHELL_RUNTIME_FILES) {
      assert.ok(production.manifest.files.some(({ path }) => path === file), file);
      assert.ok(development.manifest.files.some(({ path }) => path === file), file);
    }
    const closure = await assertStagedElectronShellModuleLinkage(production.output);
    assert.ok(closure.includes("apps/electron/desktop-updater.js"));
    const developmentClosure = await assertStagedElectronShellModuleLinkage(development.output);
    assert.ok(developmentClosure.includes("apps/electron/desktop-macos-keychain.js"));
  });
});

test("rehearsal source staging binds each updater semantic version to its runtime manifest", async () => {
  await withTemporaryDirectory(async (root) => {
    const staged = [];
    const metadataByCandidate = new Map();
    for (const [candidate, version, buildNumber] of [
      ["current", REHEARSAL_CURRENT_VERSION, "2026090701"],
      ["next", REHEARSAL_NEXT_VERSION, "2026090702"],
    ]) {
      const metadata = createProductionDistributionMetadata({
        buildNumber,
        rehearsal: candidate,
        rehearsalCurrentVersion: REHEARSAL_CURRENT_VERSION,
        rehearsalNextVersion: REHEARSAL_NEXT_VERSION,
        sourceRevision: SOURCE_REVISION,
        target: "darwin-arm64",
      });
      metadataByCandidate.set(candidate, metadata);
      const result = await buildElectronApp({
        output: join(root, candidate, "app"),
        target: "darwin-arm64",
        packagingProfile: "production",
        packageVersion: version,
        distributionMetadata: metadata,
      });
      const packageJson = JSON.parse(await readFile(join(result.output, "package.json"), "utf8"));
      const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
      assert.equal(packageJson.version, version, candidate);
      assert.equal(packageJson.tibotattleSourceReleaseVersion, RELEASE_VERSION, candidate);
      assert.deepEqual(packageJson.tibotattleDistribution, metadata, candidate);
      assert.equal(manifest.releaseVersion, version, candidate);
      assert.equal(manifest.target, "darwin", candidate);
      assert.equal(manifest.architecture, "arm64", candidate);
      await assertStagedHandoverCompanionReady({ output: result.output, root: join(root, candidate) });
      await assertStagedReleaseManifestRejects({
        output: result.output,
        root: join(root, candidate),
        overrides: { tibotattleSourceReleaseVersion: "0.1.18-preview.1" },
      });
      await assertStagedReleaseManifestRejects({
        output: result.output,
        root: join(root, candidate),
        overrides: { version: "0.1.19-native-to-electron-handover.99" },
      });
      staged.push(result.output);
    }
    assert.notEqual(staged[0], staged[1]);
    await buildElectronApp({
      output: staged[0],
      replace: true,
      target: "darwin-arm64",
      packagingProfile: "production",
      packageVersion: REHEARSAL_CURRENT_VERSION,
      distributionMetadata: metadataByCandidate.get("current"),
    });
    await assert.rejects(
      () => buildElectronApp({
        output: staged[0],
        replace: true,
        target: "darwin-arm64",
        packagingProfile: "production",
        packageVersion: REHEARSAL_NEXT_VERSION,
        distributionMetadata: metadataByCandidate.get("next"),
      }),
      (error) => error?.code === "ELECTRON_RUNTIME_EXISTING_OUTPUT_INVALID",
    );
  });
});
