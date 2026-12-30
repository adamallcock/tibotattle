"use strict";

// Signed releases keep the production bundle identifier, so their build
// numbers must advance from the last installed shared-identity dogfood build.
// Freeze the owner-reviewed allocations per marketing version and channel;
// adding a future release is an explicit policy change, never an implicit
// timestamp or environment-controlled counter.
// The 0.1.17 RC2 used 1023, RC3 used 1023.1, installed startup-recovery RC4
// used 1023.2, installed integrated RC5 used 1023.3, and installed accounting-
// deadline RC6 used 1023.4, and the retired-checkpoint RC7 used 1023.5. The
// fitted-transition correction used RC8 allocation 1023.6. RC9 reserves 1023.7
// for refresh-policy, selected-plan Trends, and last-good snapshot corrections,
// preserving allocated stable 1024. Allocation is not built/installed evidence.
const SIGNED_MACOS_BUNDLE_VERSION_PLAN = Object.freeze({
  "0.1.17": Object.freeze({
    "internal-dogfood": "1023.7",
    stable: "1024",
  }),
  // Separate ARM and Intel installers share the same source and build ordering.
  // Preserve signed Intel RC1 1025 and combined Astra/Intel RC2 1025.1.
  // RC3 reserves 1025.2 for parser-upgrade deadlines and paginated seed isolation.
  // Allocation does not establish signing, installation, or publication.
  "0.1.18": Object.freeze({
    "internal-dogfood": "1025.2",
    stable: "1026",
  }),
  // First native-Sparkle-to-Electron stable allocation. Timestamp buildNumber
  // remains independent artifact provenance, never an Apple bundle version.
  "0.1.21": Object.freeze({ stable: "1028" }),
  // Combined desktop follow-up; preserve native and Electron update ordering.
  "0.1.22": Object.freeze({ stable: "1029" }),
  // Next desktop candidate; allocation alone is not signed artifact evidence.
  "0.1.23": Object.freeze({ stable: "1030" }),
  // Supersede unpublished candidate 1031 after its native-upgrade qualification
  // found startup diagnostics occupying the migration target. Qualification
  // and publication of this replacement allocation remain separate gates.
  "0.1.24": Object.freeze({ stable: "1032" }),
  // The 0.1.25 successor advances both signed Mac architectures together.
  // Source, artifact, installed-upgrade and publication proof remain distinct.
  "0.1.25": Object.freeze({ stable: "1033" }),
  // Owner-selected successor after the held 0.1.25 candidate. Allocation is
  // not signed, installed, or published release evidence.
  "0.1.26": Object.freeze({ stable: "1034" }),
  // Successor to the published 0.1.26 release on both Mac architectures.
  // Allocation remains separate from candidate provenance and release proof.
  "0.1.27": Object.freeze({ stable: "1035" }),
  // Replacement includes new source and dependency fixes; never reuse 0.1.27
  // artifacts or receipts. Timestamp provenance remains independently bound.
  "0.1.28": Object.freeze({ stable: "1036" }),
  // GPT-6.1 Terra successor; provenance build 2026102601 is independent.
  // Allocation alone does not establish signed or installed release evidence.
  "0.1.29": Object.freeze({ stable: "1037" }),
  // 0.1.30 advances both Mac architectures; 2026112101 is provenance only.
  "0.1.30": Object.freeze({ stable: "1038" }),
  // Durable local history release; 2026112701 is independent provenance.
  "0.1.31": Object.freeze({ stable: "1039" }),
  // GPT-6.3 Astra candidate with independent provenance build 2026121101.
  "0.1.32": Object.freeze({ stable: "1040" }),
  // Guarded model history with independent provenance build 2026122001.
  "0.1.33": Object.freeze({ stable: "1041" }),
  // Signed catalog reader. Build 2026122101 identifies the candidate separately.
  "0.1.34": Object.freeze({ stable: "1042" }),
  // Community recovery. Provenance build 2026122701.
  "0.1.35": Object.freeze({ stable: "1043" }),
  // Skip the unshipped 1043 candidate. Provenance build 2026122801.
  "0.1.36": Object.freeze({ stable: "1044" }),
  // Resumable contribution checks. Provenance build 2026123001.
  "0.1.37": Object.freeze({ stable: "1045" }),
});

module.exports = { SIGNED_MACOS_BUNDLE_VERSION_PLAN };
