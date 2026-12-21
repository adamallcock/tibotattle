import assert from "node:assert/strict";
import test from "node:test";

import {
  createLocalExportResourceContext,
} from "../src/application/index.js";
import {
  ExportResourceLimitError,
} from "../src/export/index.js";
import * as platform from "../src/platform/index.js";

const PLATFORM_PUBLIC_EXPORTS = Object.freeze([
  "CODEX_CONFIG_RETAINED_KEYS",
  "CODEX_CONFIG_SERVICE_TIER_STATUSES",
  "COMPRESSED_ROLLOUT_LIMITS",
  "CONTRIBUTION_DEVICE_READER_CODE_IDENTIFIER",
  "CONTRIBUTION_DEVICE_READER_TEAM_IDENTIFIER",
  "ClaudeCallbackLifecycleError",
  "EXPORT_IDENTITY_KEYCHAIN_CAPABILITIES",
  "ExportIdentityKeychainError",
  "KEYTAR_DARWIN_ARM64_SHA256",
  "KEYTAR_SIGNING_CODE_IDENTIFIER",
  "KEYTAR_SIGNING_TEAM_IDENTIFIER",
  "LINUX_ACCOUNT_OBSERVATION_BROKER_CAPABILITY",
  "LINUX_ACCOUNT_OBSERVATION_BROKER_INTEGRATION_STATUS",
  "LINUX_ACCOUNT_OBSERVATION_BROKER_IPC_ENV",
  "LINUX_ACCOUNT_OBSERVATION_BROKER_IPC_MARKER",
  "LinuxAccountObservationBrokerError",
  "MACOS_APP_KEYCHAIN_CAPABILITIES",
  "MACOS_KEYCHAIN_BROKER_CAPABILITY_NAMES",
  "NODE_CATALOG_CRYPTO",
  "ROLLOUT_LINE_BYTES",
  "WINDOWS_ACCOUNT_OBSERVATION_BROKER_CAPABILITY",
  "WINDOWS_ACCOUNT_OBSERVATION_BROKER_INTEGRATION_STATUS",
  "WINDOWS_ACCOUNT_OBSERVATION_BROKER_IPC_ENV",
  "WINDOWS_ACCOUNT_OBSERVATION_BROKER_IPC_MARKER",
  "WINDOWS_ACCOUNT_OBSERVATION_BROKER_IPC_SCHEMA",
  "WINDOWS_ACCOUNT_OBSERVATION_BROKER_PROTOCOL_VERSION",
  "WINDOWS_ACCOUNT_OBSERVATION_BROKER_REQUEST_KIND",
  "WINDOWS_ACCOUNT_OBSERVATION_BROKER_RESPONSE_KIND",
  "WINDOWS_BINDING_PROVENANCE_CONTRACT_VERSION",
  "WINDOWS_PRODUCTION_READINESS",
  "WINDOWS_PRODUCTION_READINESS_CONTRACT_VERSION",
  "WINDOWS_PRODUCTION_READINESS_FACTS",
  "WINDOWS_PROTECTED_STATE_STORE_CONTRACT_VERSION",
  "WINDOWS_PROTECTED_STATE_STORE_DEFAULT_MAX_BYTES",
  "WINDOWS_QUALIFICATION_MODE_ACCOUNTING_SOURCE_MODE",
  "WINDOWS_QUALIFICATION_MODE_CONTRACT_VERSION",
  "WINDOWS_QUALIFICATION_MODE_ENVIRONMENT_VALUE",
  "WINDOWS_QUALIFICATION_MODE_ENVIRONMENT_VARIABLE",
  "WINDOWS_QUALIFICATION_MODE_PRODUCTION_SAFE",
  "WINDOWS_QUALIFICATION_MODE_QUALIFICATION_ONLY",
  "WINDOWS_QUALIFICATION_MODE_TEST_LANE",
  "WindowsAccountObservationBrokerError",
  "WindowsProductionReadinessError",
  "WindowsProtectedStateStoreError",
  "WindowsQualificationModeError",
  "assertOwnerControlledDirectory",
  "assertWindowsFilesystemProductionSafe",
  "assertWindowsProductionBackend",
  "assertWindowsProductionReadiness",
  "assertWindowsQualificationResourceAuthority",
  "attachAccountlessParentChannel",
  "attachLinuxAccountObservationBrokerIpcServer",
  "attachWindowsAccountObservationBrokerIpcServer",
  "compressedRolloutHandle",
  "contributionDeviceDurableAddArguments",
  "contributionDeviceReaderRequirement",
  "contributionDeviceReaderRequirementVerificationArguments",
  "createAccountlessChildChannel",
  "createClaudeCallbackLifecycleContext",
  "createExportIdentityKeychainBackend",
  "createExportSetVerificationStorageContext",
  "createLinuxAccountObservationBrokerBackendFromEnvironment",
  "createLocalCodexLogPorts",
  "createLocalContributionSyncQueueStorageContext",
  "createLocalExportSourcePorts",
  "createOwnerOnlyAutomaticContributionStorageContext",
  "createOwnerOnlyExportArtifactStorageContext",
  "createOwnerOnlyExportDeletionPreflightInspector",
  "createOwnerOnlyExportDeletionStorage",
  "createOwnerOnlyExportWorkspaceDiscardPreflight",
  "createOwnerOnlyExportWorkspaceDiscardStorage",
  "createOwnerOnlyExportWorkspaceLeaseContext",
  "createOwnerOnlyExportWorkspaceStorageContext",
  "createSourceFileAccess",
  "createTelemetryPerformanceEnvelope",
  "createTelemetryV11Envelope",
  "createTelemetryV12Envelope",
  "createValidatedSnapshotStore",
  "createWindowsAccountObservationBrokerBackend",
  "createWindowsAccountObservationBrokerBackendFromEnvironment",
  "createWindowsAccountObservationBrokerTransport",
  "createWindowsFilesystemAdapter",
  "createWindowsProductionCapabilityBackend",
  "createWindowsProductionReadinessAttestation",
  "createWindowsProtectedStateStore",
  "createWindowsQualificationModeContext",
  "createWorkUsageProjectResolver",
  "decodeWindowsAccountObservationBrokerSecret",
  "defaultActivityMarkerFile",
  "defaultExportSecretFile",
  "defaultExportStateDirectory",
  "deleteExportIdentityKeychainItemByAttributes",
  "deriveAccountScopeId",
  "deriveEventId",
  "deriveEventOccurrenceId",
  "deriveExportPseudonym",
  "deriveExportPseudonymV2",
  "deriveMarkerId",
  "deriveMarkerOccurrenceId",
  "deriveModelFingerprint",
  "deriveParticipantId",
  "deriveQuotaStateId",
  "deriveSessionScopeId",
  "deriveSnapshotId",
  "deriveSnapshotObservationId",
  "encodeParticipantSecret",
  "encodeWindowsAccountObservationBrokerSecret",
  "exportIdentityKeychainAttributeDeleteArguments",
  "exportIdentityKeychainAttributeProbeArguments",
  "exportIdentityKeychainCapabilitiesForEnvironment",
  "exportIdentityKeychainItemPresenceByAttributes",
  "forEachRolloutLine",
  "ingestTimingFile",
  "inspectCompressedRollout",
  "inspectParticipantSecret",
  "isCompressedRolloutSource",
  "isLinuxAccountObservationBrokerBackend",
  "isLinuxAccountObservationBrokerIpcChannel",
  "isWindowsAccountObservationBrokerBackend",
  "isWindowsAccountObservationBrokerError",
  "isWindowsAccountObservationBrokerIpcChannel",
  "isWindowsFilesystemAdapter",
  "isWindowsFilesystemIdentity",
  "isWindowsProtectedStateStore",
  "isWindowsProtectedStateStoreError",
  "isWindowsQualificationModeContext",
  "isWindowsQualificationModeContextFor",
  "isWindowsQualificationProtectedStateStoreFor",
  "keytarSignedBindingRequirement",
  "keytarSignedBindingVerificationArguments",
  "legacyWorkingDirectorySecretFile",
  "loadExportIdentityKeychainBinding",
  "loadOrCreateParticipantSecret",
  "localIsProxy",
  "localPlatformName",
  "lstatIfExists",
  "macOSKeychainBrokerCapabilityName",
  "nodeCatalogSha256Hex",
  "nodeCatalogVerifyEd25519",
  "normalizeWorkUsageRepositoryOrigin",
  "openTimingStore",
  "participantSecretBackendRetirementFile",
  "participantSecretLegacyRetirementFile",
  "randomBundleId",
  "readBoundedDirectoryEntries",
  "readBoundedJsonLines",
  "readBoundedUtf8LineEntries",
  "readBoundedUtf8Lines",
  "readCodexConfigServiceTier",
  "readCodexLocalRepositoryOrigins",
  "readCodexLocalThreadAncestry",
  "readCodexLocalThreadMetadata",
  "readCompressedRolloutBytes",
  "readExportCompatibilityArtifactSet",
  "readOwnerOnlyLocalMetadataBundlePair",
  "readTimingRows",
  "rotateParticipantSecret",
  "sha256Hex",
  "supportsCompressedRollouts",
  "syncDirectory",
  "timingReport",
  "validateTelemetryPerformanceEnvelope",
  "windowsAccountObservationBrokerConfiguration",
  "windowsNativeUnsignedContentDigest",
  "withParticipantSecretLease",
]);

test("platform adapters expose one exact reviewed public API", () => {
  assert.deepEqual(Object.keys(platform).sort(), [...PLATFORM_PUBLIC_EXPORTS]);
  for (const privateWindowsAdapter of [
    "KEYTAR_WIN32_X64_SHA256",
    "createWindowsCredentialManagerBackend",
    "loadAuditedWindowsCredentialBinding",
    "loadWindowsFilesystemBinding",
    "runWindowsCredentialManagerProbe",
  ]) {
    assert.equal(Object.hasOwn(platform, privateWindowsAdapter), false);
  }
  assert.equal(typeof platform.createWindowsFilesystemAdapter, "function");
});

test("local export resource context injects runtime ports and fixed marker limits", async () => {
  const calls = [];
  const context = createLocalExportResourceContext({
    readBoundedJsonLines: async (path, options) => {
      calls.push({ path, options });
      return [{ source: "fixture" }];
    },
    clock: () => 10,
    rss: () => 20,
  });

  const guard = context.createGuard();
  assert.equal(guard.snapshot().peakRssBytes, 20);
  assert.deepEqual(
    await context.readActivityMarkers("/private/activity.jsonl", {
      resourceGuard: guard,
    }),
    [{ source: "fixture" }],
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/private/activity.jsonl");
  assert.equal(calls[0].options.maximumFileBytes, 32 * 1024 * 1024);
  assert.equal(calls[0].options.maximumLineBytes, 16 * 1024 * 1024);
  assert.equal(calls[0].options.maximumRecords, 100_000);
  assert.equal(calls[0].options.resourceGuard, guard);
  const error = calls[0].options.createLimitError("line_bytes");
  assert.equal(error instanceof ExportResourceLimitError, true);
  assert.equal(error.code, "export_resource_line_bytes");
});

test("pure resource guards require explicit runtime ports", () => {
  assert.throws(
    () => createLocalExportResourceContext({
      readBoundedJsonLines: async () => [],
      clock: null,
      rss: () => 0,
    }),
    /clock must be a function/,
  );
});
