-- analytics_v2 catalog deltas (S-DELTA, kernel K_B): the identity catalog,
-- stale cause 4 (catalog_changed) and the v2 price-input projection.
--
-- S-PRICE (catalog 0001) closed three things on purpose so that a catalog delta could
-- not arrive unreviewed: analytics_v2_manifest_prices.catalog_delta = 'none',
-- analytics_v2_price_transition_stale.cause 1..3, and K-REPRICE's (0077)
-- analytics_v2_contribution_price_inputs.projection_version = v1. This file
-- widens each of them to a new CLOSED set, and records, for every price
-- identity a K_B or later image writes, the model catalog it bound:
--   * catalog_delta IN ('none', 'models'): 'models' = the bound model-catalog
--     exports differ from the kernel's compiled ones (models appended, or a
--     one-way C18 transition); 'none' keeps catalog 0001's meaning;
--   * cause 4 = catalog_changed: an owner-day one of whose events is composed
--     under another provider by the new identity (the exact-match provider
--     derivation, owner decision B-6), with no card change of its own;
--   * projection_version v2: the stored price-input document also records,
--     per name tuple, whether the provider was derived (raw provider kept).
-- It adds one append-only table, analytics_v2_price_identity_catalogs, and
-- requires METHOD 2 to name one catalog core on both sides (the transition
-- trigger function is replaced, with catalog 0001's two clauses kept verbatim). A
-- catalog core digests the provider-derivation version together with the
-- catalog version and the six-field models, so one core names one
-- derivation; derivation_version records it explicitly as well.
--
-- CONTRACT (drop + add-constraint). Each widened CHECK keeps its
-- auto-generated name, and the precondition aborts with nothing changed
-- unless all three definitions are exactly catalog 0001's / 0077's and the replaced
-- trigger function's body is exactly catalog 0001's (names, pg_get_constraintdef
-- texts and md5(prosrc) confirmed on a local PostgreSQL 17 schema built from
-- the primary chain 0001-0080, 2026-10-13). Each new set contains the old
-- one, so every stored row, and every write the previous image (K_A) makes
-- between migrate and roll, is admitted as before at the SQL level: K_A
-- writes catalog_delta 'none', causes 1..3 and v1 inputs only, and never
-- writes an identity catalog row; a missing row reads as an unknown catalog
-- (NULL), which never satisfies a method-2 comparison against a known one.
-- The previous image's readers meet cause 4 or v2 inputs only after a K_B
-- run wrote them, and by then ANALYTICS_V2_KERNEL_REGRESSION already refuses
-- that image. A previous revision behind the exact-history receipt fence
-- refuses storage-gated routes between migrate and roll (module header).
--
-- Catalog series 0002. Apply after catalog 0001. The catalog series
-- has its own migration receipt and leaves the primary chain unchanged.
--
-- DEPENDENCIES. 0070 (catalog_manifests, catalog_envelope_payload_text),
-- 0072 (analytics_v2_kernel_prices, analytics_v2_price_append_only()), 0077
-- (contribution price inputs) and catalog 0001 (identities, transitions, stale rows,
-- the identity functions). On an earlier schema the precondition fails first
-- (42P01 / 42883) and the runner rolls the whole file back.
--
-- LOCKS AND COST. Each ALTER takes ACCESS EXCLUSIVE on its table for one
-- validation scan of a small integer or text column: analytics_v2_manifest_prices
-- (a handful of rows), analytics_v2_price_transition_stale (one row per stale
-- owner-day of a recorded transition) and analytics_v2_contribution_price_inputs
-- (one row per saved contribution version; the scan reads the heap, not the
-- TOASTed inputs). Run only with the scheduled Jobs paused, and rehearse on a
-- copy first (root AGENTS.md); the runner's 5 s lock and 30 s statement
-- timeouts apply. No row is inserted, updated or deleted.
--
-- GRANTS. None. The migrate job re-grants DML on every table; the new
-- functions stay PUBLIC-executable like catalog 0001's, so the runtime role can fire
-- the triggers.

-- Preconditions (reads only). A false premise aborts the whole file.
DO $$
DECLARE delta_definition text; cause_definition text; projection_definition text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO delta_definition FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'analytics_v2_manifest_prices'::regclass
     AND c.conname = 'analytics_v2_manifest_prices_catalog_delta_check' AND c.contype = 'c';
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO cause_definition FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'analytics_v2_price_transition_stale'::regclass
     AND c.conname = 'analytics_v2_price_transition_stale_cause_check' AND c.contype = 'c';
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO projection_definition FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'analytics_v2_contribution_price_inputs'::regclass
     AND c.conname = 'analytics_v2_contribution_price_inputs_projection_version_check' AND c.contype = 'c';
  IF delta_definition IS DISTINCT FROM 'CHECK ((catalog_delta = ''none''::text))'
     OR cause_definition IS DISTINCT FROM 'CHECK (((cause >= 1) AND (cause <= 3)))'
     OR projection_definition IS DISTINCT FROM 'CHECK ((projection_version = ''analytics-v2-price-input-v1''::text))'
     OR pg_catalog.to_regprocedure('analytics_v2_price_identity_registry(smallint,integer)') IS NULL
     OR pg_catalog.to_regprocedure('analytics_v2_price_identity_class(smallint,integer)') IS NULL
     OR (SELECT pg_catalog.md5(p.prosrc) FROM pg_catalog.pg_proc p
          WHERE p.oid = pg_catalog.to_regprocedure('analytics_v2_price_transition_identities()'))
        IS DISTINCT FROM '515e1e29fb6480f0dd9210a6e73f5c1f' THEN
    RAISE EXCEPTION 'analytics_v2_catalog_delta_premise_unexpected' USING ERRCODE = 'P1005';
  END IF;
END;
$$;

-- 1. The three widened CHECKs (same names; each new set contains the old one).
ALTER TABLE analytics_v2_manifest_prices
  DROP CONSTRAINT analytics_v2_manifest_prices_catalog_delta_check,
  ADD CONSTRAINT analytics_v2_manifest_prices_catalog_delta_check
    CHECK (catalog_delta IN ('none', 'models'));
ALTER TABLE analytics_v2_price_transition_stale
  DROP CONSTRAINT analytics_v2_price_transition_stale_cause_check,
  ADD CONSTRAINT analytics_v2_price_transition_stale_cause_check
    CHECK (cause BETWEEN 1 AND 4);
ALTER TABLE analytics_v2_contribution_price_inputs
  DROP CONSTRAINT analytics_v2_contribution_price_inputs_projection_version_check,
  ADD CONSTRAINT analytics_v2_contribution_price_inputs_projection_version_check
    CHECK (projection_version IN ('analytics-v2-price-input-v1', 'analytics-v2-price-input-v2'));

-- The compat.catalogVersion of one loaded catalog manifest, from its stored
-- envelope (the loader verified the signature). NULL when not loaded.
CREATE FUNCTION analytics_v2_catalog_manifest_catalog_version(catalog_version integer)
RETURNS text LANGUAGE sql STABLE SET search_path FROM CURRENT AS $$
  SELECT p.payload #>> '{compat,catalogVersion}'
    FROM catalog_manifests m
    CROSS JOIN LATERAL (SELECT catalog_envelope_payload_text(m.envelope_text)::jsonb AS payload) AS p
   WHERE m.version = catalog_version
$$;

-- 2. The model catalog each identity a K_B or later image writes bound.
--    (k, 1): the kernel's compiled catalog, always 'none'. (k, m >= 2): the
--    manifest's, 'none' only when its core equals (k, 1)'s.
CREATE TABLE analytics_v2_price_identity_catalogs (
  kernel_id smallint NOT NULL REFERENCES analytics_v2_kernel_prices(kernel_id),
  manifest_version integer NOT NULL CHECK (manifest_version >= 1),
  catalog_delta text NOT NULL CHECK (catalog_delta IN ('none', 'models')),
  catalog_version text NOT NULL CHECK (catalog_version ~ '^[A-Za-z0-9._:-]{1,128}$'),
  catalog_core_sha256 char(64) NOT NULL CHECK (catalog_core_sha256 ~ '^[0-9a-f]{64}$'),
  derivation_version text NOT NULL CHECK (derivation_version = 'analytics-v2-provider-derivation-v1'),
  registered_at timestamptz NOT NULL,
  PRIMARY KEY (kernel_id, manifest_version),
  CHECK (manifest_version >= 2 OR catalog_delta = 'none')
);

-- A manifest identity's catalog row names that identity's manifest-prices row
-- (same delta) and the stored envelope's catalogVersion, after the kernel's
-- compiled row; 'none' repeats the compiled core and version, 'models' does
-- not repeat the compiled core.
CREATE FUNCTION analytics_v2_price_identity_catalog_matches()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NEW.manifest_version >= 2 AND (
       NOT EXISTS (SELECT 1 FROM analytics_v2_manifest_prices p
                    WHERE p.kernel_id = NEW.kernel_id AND p.manifest_version = NEW.manifest_version
                      AND p.catalog_delta = NEW.catalog_delta)
       OR analytics_v2_catalog_manifest_catalog_version(NEW.manifest_version) IS DISTINCT FROM NEW.catalog_version
       OR NOT EXISTS (SELECT 1 FROM analytics_v2_price_identity_catalogs c
                       WHERE c.kernel_id = NEW.kernel_id AND c.manifest_version = 1
                         AND ((NEW.catalog_delta = 'none' AND c.catalog_core_sha256 = NEW.catalog_core_sha256
                               AND c.catalog_version = NEW.catalog_version)
                           OR (NEW.catalog_delta = 'models' AND c.catalog_core_sha256 <> NEW.catalog_core_sha256)))) THEN
    RAISE EXCEPTION 'analytics_v2_price_identity_catalog_mismatch' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER analytics_v2_price_identity_catalog_matches
BEFORE INSERT ON analytics_v2_price_identity_catalogs
FOR EACH ROW EXECUTE FUNCTION analytics_v2_price_identity_catalog_matches();

CREATE TRIGGER analytics_v2_price_identity_catalogs_append_only BEFORE UPDATE OR DELETE
ON analytics_v2_price_identity_catalogs FOR EACH ROW EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_price_identity_catalogs_no_truncate BEFORE TRUNCATE
ON analytics_v2_price_identity_catalogs FOR EACH STATEMENT EXECUTE FUNCTION analytics_v2_price_append_only();

-- A manifest identity with a catalog delta names its catalog by commit (the
-- catalog row follows its manifest-prices row in the same transaction).
CREATE FUNCTION analytics_v2_manifest_prices_names_catalog()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NEW.catalog_delta <> 'none' AND NOT EXISTS (SELECT 1 FROM analytics_v2_price_identity_catalogs c
       WHERE c.kernel_id = NEW.kernel_id AND c.manifest_version = NEW.manifest_version
         AND c.catalog_delta = NEW.catalog_delta) THEN
    RAISE EXCEPTION 'analytics_v2_manifest_prices_catalog_unnamed' USING ERRCODE = 'P1005';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER analytics_v2_manifest_prices_names_catalog
AFTER INSERT ON analytics_v2_manifest_prices DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION analytics_v2_manifest_prices_names_catalog();

-- The catalog core an identity bound, or NULL when unknown (an identity
-- written by an image before K_B).
CREATE FUNCTION analytics_v2_price_identity_catalog(identity_kernel smallint, identity_manifest integer)
RETURNS text LANGUAGE sql STABLE SET search_path FROM CURRENT AS $$
  SELECT c.catalog_core_sha256::text FROM analytics_v2_price_identity_catalogs c
   WHERE c.kernel_id = identity_kernel AND c.manifest_version = identity_manifest
$$;

-- 3. Method 2 also needs one catalog core on both sides (catalog 0001's clauses kept).
CREATE OR REPLACE FUNCTION analytics_v2_price_transition_identities()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NOT analytics_v2_price_identity_registered(NEW.to_kernel, NEW.to_manifest)
     OR NOT analytics_v2_price_identity_registered(NEW.from_kernel, NEW.from_manifest) THEN
    RAISE EXCEPTION 'analytics_v2_price_identity_unregistered' USING ERRCODE = 'P1005';
  END IF;
  IF NEW.proof_method = 2
     AND (analytics_v2_price_identity_class(NEW.from_kernel, NEW.from_manifest) IS DISTINCT FROM NEW.pricing_class_id
       OR analytics_v2_price_identity_class(NEW.to_kernel, NEW.to_manifest) IS DISTINCT FROM NEW.pricing_class_id
       OR analytics_v2_price_identity_registry(NEW.from_kernel, NEW.from_manifest)
            IS DISTINCT FROM analytics_v2_price_identity_registry(NEW.to_kernel, NEW.to_manifest)
       OR analytics_v2_price_identity_catalog(NEW.from_kernel, NEW.from_manifest)
            IS DISTINCT FROM analytics_v2_price_identity_catalog(NEW.to_kernel, NEW.to_manifest)) THEN
    RAISE EXCEPTION 'analytics_v2_price_transition_class_unproven' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;
