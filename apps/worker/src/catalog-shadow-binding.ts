/**
 * The catalog shadow's two content addresses: the report hash and the
 * binding a production catalog change must present.
 *
 * The binding ties a pin plan to one shadow outcome: the schema, the kernel,
 * the (from, candidate) selection pair, the verdict and the report hash. The
 * shadow issues it only for a complete report with a bindable verdict
 * (`changes` only with explicit acceptance). The pin operation reproduces the
 * report against retained data and checks this binding before applying it.
 * The hash alone is not authentication.
 *
 * Pure: imports only the canonical JSON serializer and the SHA-256 helper.
 */

import { canonicalJson } from "./canonical-json";
import { sha256Hex } from "./crypto";

export const CATALOG_SHADOW_REPORT_METHOD = "analytics-catalog-shadow-report-v1" as const;
export const CATALOG_SHADOW_BINDING_METHOD = "catalog-shadow-binding-v2" as const;
export const CATALOG_SHADOW_VERDICTS = Object.freeze(
  ["no_change", "equivalent_only", "changes", "violation", "unproven"] as const);
export type CatalogShadowVerdict = (typeof CATALOG_SHADOW_VERDICTS)[number];
export const CATALOG_SHADOW_BINDABLE_VERDICTS = Object.freeze(["no_change", "equivalent_only", "changes"] as const);
export type CatalogShadowBindableVerdict = (typeof CATALOG_SHADOW_BINDABLE_VERDICTS)[number];

/** One side of the shadow's pair: a D2 selection (version 1 is the compiled catalog, digest null). */
export interface CatalogShadowSelection {
  readonly manifestVersion: number;
  readonly manifestDigest: string | null;
}

const SHA256 = /^[0-9a-f]{64}$/u;
const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/u;

function invalid(): never {
  throw new TypeError("CATALOG_SHADOW_BINDING_INVALID");
}

function selection(value: CatalogShadowSelection): [number, string | null] {
  const version = value?.manifestVersion;
  const digest = value?.manifestDigest;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1
      || (version === 1 ? digest !== null : typeof digest !== "string" || !SHA256.test(digest))) {
    invalid();
  }
  return [version, digest];
}

/** sha256Hex(canonicalJson([CATALOG_SHADOW_REPORT_METHOD, core])); the core carries no clock, timing or owner. */
export function catalogShadowReportSha256(core: object): Promise<string> {
  if (core === null || typeof core !== "object" || Array.isArray(core)) invalid();
  return sha256Hex(canonicalJson([CATALOG_SHADOW_REPORT_METHOD, core]));
}

/**
 * sha256Hex(canonicalJson([CATALOG_SHADOW_BINDING_METHOD, schema, kernelId,
 * from.version, from.digest, candidate.version, candidate.digest, verdict,
 * reportSha256])).
 */
export function catalogShadowBindingSha256({ schema, kernelId, from, candidate, verdict, reportSha256 }: {
  schema: string;
  kernelId: number;
  from: CatalogShadowSelection;
  candidate: CatalogShadowSelection;
  verdict: CatalogShadowBindableVerdict;
  reportSha256: string;
}): Promise<string> {
  if (typeof schema !== "string" || !SCHEMA.test(schema)
      || typeof kernelId !== "number" || !Number.isSafeInteger(kernelId) || kernelId < 1
      || !(CATALOG_SHADOW_BINDABLE_VERDICTS as readonly unknown[]).includes(verdict)
      || typeof reportSha256 !== "string" || !SHA256.test(reportSha256)) {
    invalid();
  }
  return sha256Hex(canonicalJson([CATALOG_SHADOW_BINDING_METHOD, schema, kernelId, ...selection(from),
    ...selection(candidate), verdict, reportSha256]));
}
