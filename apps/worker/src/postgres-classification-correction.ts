import {
  canonicalTelemetryV11Json,
  parseTelemetryV11Record,
  parseTelemetryV12Record,
  REVIEWED_CODEX_MODEL_IDS,
  type TelemetryV11Record,
  type TelemetryV12Record,
} from "@app-usagemonitor/telemetry-contract";
import { sha256Hex } from "./crypto";
import { parseStrictJson } from "./strict-json";
import { encodeTypedTelemetryRecord, typedTelemetryCanonicalRecords } from "./typed-telemetry-codec";
import { telemetryV11LegacyProjection } from "./telemetry-v11-compatibility";
import { telemetryV12AnalyticalProjection } from "./telemetry-v12-compatibility";

/** Classification amendments are distinct from usage-total-correction-v1. */
export const POSTGRES_CLASSIFICATION_CORRECTION_METHOD = "classification-correction-v1" as const;
/**
 * S-ORIGIN F4. v2 is v1 with the compiled reviewed-id list replaced by the
 * wire grammar, so its re-proof never depends on a catalog or a pin: a stored
 * v2 link proves the same way under every later catalog. Intake admits a v2
 * link only where v1 refuses and the target is a catalogued Codex model
 * (postgres-classification-activation.ts); readers re-prove each link with
 * its own stored method and never re-apply that intake rule.
 */
export const POSTGRES_CLASSIFICATION_CORRECTION_METHOD_V2 = "classification-correction-v2" as const;
export const POSTGRES_CLASSIFICATION_CORRECTION_METHODS = Object.freeze([
  POSTGRES_CLASSIFICATION_CORRECTION_METHOD, POSTGRES_CLASSIFICATION_CORRECTION_METHOD_V2,
] as const);
export type PostgresClassificationCorrectionMethod = (typeof POSTGRES_CLASSIFICATION_CORRECTION_METHODS)[number];
/** The telemetry v1.1/v1.2 token grammar, case preserved (v2's only model rule). */
const CLASSIFICATION_CORRECTION_V2_MODEL = /^[A-Za-z0-9._:-]{1,64}$/u;
export const MAX_POSTGRES_CLASSIFICATION_RECORD_BYTES = 16_384;
export type PostgresClassificationFormat = 10 | 11 | 12;
export type PostgresClassificationStream = "usage" | "session";
export type PostgresClassificationKind = "usage-model" | "usage-provider" | "usage-model-provider" | "session-provider";

export class PostgresClassificationCorrectionError extends Error {
  readonly code = "POSTGRES_CLASSIFICATION_CORRECTION_INVALID";
  constructor() { super("POSTGRES_CLASSIFICATION_CORRECTION_INVALID"); }
}

export interface PostgresClassificationCorrection {
  readonly methodVersion: PostgresClassificationCorrectionMethod;
  readonly kind: PostgresClassificationKind;
  readonly beforeDigest: string;
  readonly afterDigest: string;
  readonly invariantDigest: string;
  readonly beforeRecordJson: string;
  readonly afterRecordJson: string;
  /**
   * The after record's classification in the before record's format (the
   * fields the rule compared). Not hashed and not stored: it is what an
   * intake rule may test, so v1 digests are unchanged.
   */
  readonly comparableAfter: Readonly<{ provider: string; modelId: string | null }>;
}

function fail(): never { throw new PostgresClassificationCorrectionError(); }

function parsedRecord(format: PostgresClassificationFormat, stream: PostgresClassificationStream,
  input: string): Record<string, unknown> {
  if (typeof input !== "string" || new TextEncoder().encode(input).byteLength > MAX_POSTGRES_CLASSIFICATION_RECORD_BYTES) fail();
  try {
    const value = parseStrictJson(input);
    if (format === 10) {
      const fields = encodeTypedTelemetryRecord("v1", value);
      if (fields.stream !== stream) fail();
      return typedTelemetryCanonicalRecords(fields).record as unknown as Record<string, unknown>;
    }
    if (format === 11) return parseTelemetryV11Record(stream, value) as unknown as Record<string, unknown>;
    if (format === 12) return parseTelemetryV12Record(stream, value) as unknown as Record<string, unknown>;
  } catch { fail(); }
  return fail();
}

/** Pure proof only. Caller independently proves immutable storage, authority,
 * current predecessor, whole-session scope and atomic activation. */
export async function preparePostgresClassificationCorrection(input: {
  readonly beforeFormat: PostgresClassificationFormat;
  readonly afterFormat: PostgresClassificationFormat;
  readonly stream: PostgresClassificationStream;
  readonly beforeRecordJson: string;
  readonly afterRecordJson: string;
  readonly beforeParserVersion?: string | null;
  readonly afterParserVersion?: string | null;
  /** Defaults to v1. */
  readonly method?: PostgresClassificationCorrectionMethod;
}): Promise<PostgresClassificationCorrection | null> {
  if (!input || (input.stream !== "usage" && input.stream !== "session")
      || ![10, 11, 12].includes(input.beforeFormat) || ![10, 11, 12].includes(input.afterFormat)
      || input.beforeFormat > input.afterFormat) fail();
  const method = input.method ?? POSTGRES_CLASSIFICATION_CORRECTION_METHOD;
  if (!(POSTGRES_CLASSIFICATION_CORRECTION_METHODS as readonly string[]).includes(method)) fail();
  // The only difference between the methods: which Codex model a repair may name.
  const admitsTarget = method === POSTGRES_CLASSIFICATION_CORRECTION_METHOD
    ? (modelId: unknown) => typeof modelId === "string" && (REVIEWED_CODEX_MODEL_IDS as readonly string[]).includes(modelId)
    : (modelId: unknown) => typeof modelId === "string" && CLASSIFICATION_CORRECTION_V2_MODEL.test(modelId);
  const before = parsedRecord(input.beforeFormat, input.stream, input.beforeRecordJson);
  const after = parsedRecord(input.afterFormat, input.stream, input.afterRecordJson);
  let comparableAfter = after;
  if (input.beforeFormat < 12 && input.afterFormat === 12) {
    comparableAfter = parsedRecord(11, input.stream,
      telemetryV12AnalyticalProjection(input.stream, after as unknown as TelemetryV12Record));
  }
  if (input.beforeFormat === 10 && input.afterFormat > 10) {
    const projection = telemetryV11LegacyProjection(input.stream, comparableAfter as unknown as TelemetryV11Record);
    if (!projection) fail();
    comparableAfter = parsedRecord(10, input.stream, projection.canonicalRecord);
  }
  const providerChanged = before.provider !== comparableAfter.provider;
  const modelChanged = input.stream === "usage" && before.modelId !== comparableAfter.modelId;
  if (providerChanged && (before.provider !== "unknown" || comparableAfter.provider !== "openai_codex")) fail();
  if (providerChanged && input.stream === "usage" && comparableAfter.modelId !== "unknown"
      && !admitsTarget(comparableAfter.modelId)) fail();
  if (modelChanged && (before.modelId !== "unknown" || comparableAfter.provider !== "openai_codex"
      || !admitsTarget(comparableAfter.modelId))) fail();
  const frozenBefore = { ...before };
  const frozenAfter = { ...comparableAfter };
  if (providerChanged) { frozenBefore.provider = null; frozenAfter.provider = null; }
  if (modelChanged) { frozenBefore.modelId = null; frozenAfter.modelId = null; }
  // v20–22 ignored Persistent and retained the earlier setting. Replaying
  // v20 against the same inputs produced Max as well as missing effort.
  // Require both immutable parser headers, a previously unidentified event,
  // and the exact reviewed successor. Never infer an effort from a model.
  const recoveredPersistent = input.beforeFormat === 12 && input.afterFormat === 12
    && modelChanged && providerChanged && comparableAfter.modelId === "gpt-6.3-astra"
    && (before.reasoningEffort === "unknown" || before.reasoningEffort === "max")
    && comparableAfter.reasoningEffort === "persistent"
    && ["unified-rollout-typed-v20", "unified-rollout-typed-v21", "unified-rollout-typed-v22"]
      .includes(input.beforeParserVersion ?? "")
    // v24 adds an independent guarded name. Its reviewed Astra identity
    // and effort semantics are unchanged from v23.
    && (input.afterParserVersion === "unified-rollout-typed-v23"
      || input.afterParserVersion === "unified-rollout-typed-v24");
  if (recoveredPersistent) frozenAfter.reasoningEffort = before.reasoningEffort;
  const frozenJson = canonicalTelemetryV11Json(frozenBefore);
  if (frozenJson !== canonicalTelemetryV11Json(frozenAfter)) fail();
  if (!providerChanged && !modelChanged) return null;
  const kind: PostgresClassificationKind = input.stream === "session" ? "session-provider"
    : modelChanged ? providerChanged ? "usage-model-provider" : "usage-model" : "usage-provider";
  // The strict parsers admit only token strings for provider and a usage modelId.
  const classification = Object.freeze({ provider: comparableAfter.provider as string,
    modelId: input.stream === "usage" ? comparableAfter.modelId as string : null });
  const beforeRecordJson = canonicalTelemetryV11Json(before);
  const afterRecordJson = canonicalTelemetryV11Json(after);
  const [beforeDigest, afterDigest, invariantDigest] = await Promise.all([
    sha256Hex(beforeRecordJson), sha256Hex(afterRecordJson),
    sha256Hex(canonicalTelemetryV11Json([method,
      input.beforeFormat, input.afterFormat, input.stream, kind, frozenBefore,
      ...(recoveredPersistent ? ["astra-persistent", input.beforeParserVersion, input.afterParserVersion] : [])])),
  ]);
  return Object.freeze({ methodVersion: method, kind,
    beforeDigest, afterDigest, invariantDigest, beforeRecordJson, afterRecordJson,
    comparableAfter: classification });
}
