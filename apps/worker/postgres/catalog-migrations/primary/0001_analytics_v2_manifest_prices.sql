-- analytics_v2 price identities keyed by (kernel_id, manifest_version)
-- (S-PRICE; K-MANIFEST audit F2). Purely additive: no CONTRACT_MIGRATIONS entry.
--
-- manifest_version 1 is the catalog compiled with the kernel (coordinator D2).
-- It is registered in analytics_v2_kernel_prices, _kernel_cards and
-- _kernel_pricing_classes, and never names catalog_manifests version 1.
-- manifest_version m >= 2 is catalog_manifests.version m, with its digest and
-- compat registry read from the stored envelope.
--
-- catalog_delta is closed to 'none': every identity's bound model catalog
-- equals its kernel's compiled one, and no catalog-driven step changes stored
-- price inputs. Pricing of a stored input is then a function of the kernel
-- code and the active price cards. Widening it is a reviewed contract change.
--
-- Review-only behaviour changes (no data change):
--   * analytics_v2_owner_day_price_matches_owner_day() also requires equal
--     manifest_version and a registered identity;
--   * new BEFORE INSERT triggers on analytics_v2_runs (identity registered),
--     analytics_v2_reprice_runs and analytics_v2_price_equivalences (identity
--     registered and registry_sha256 equal to the identity's registry).
-- Every write the previous image makes (manifest_version 1, its kernel's
-- compiled registry) passes them unchanged.
--
-- Erasure: analytics_v2_price_transition_stale is the only new owner-keyed
-- table. The offline purge, as schema owner and in its one transaction, runs:
--   ALTER TABLE analytics_v2_price_transition_stale DISABLE TRIGGER analytics_v2_price_transition_stale_append_only;
--   DELETE FROM analytics_v2_price_transition_stale WHERE owner_digest = $1;
--   ALTER TABLE analytics_v2_price_transition_stale ENABLE TRIGGER analytics_v2_price_transition_stale_append_only;
--
-- Catalog series 0001. Apply after the primary migrations through 0078
-- (or later). This series has its own receipt and does not renumber primary
-- migrations. classifyContractOperations treats this file as additive.
--
-- DEPENDENCIES. 0059 (runs, owner_day), 0069 (kernels, stamps), 0070
-- (catalog_manifests, catalog_envelope_payload_text), 0072 (kernel prices,
-- analytics_v2_price_append_only()), 0074 (pricing classes) and 0077 (reprice
-- runs, equivalences). On an earlier schema the precondition block fails first
-- with SQLSTATE 42P01 (undefined table) and the runner rolls the file back.
--
-- LOCKS AND DATA. Brief SHARE ROW EXCLUSIVE locks on analytics_v2_runs,
-- analytics_v2_reprice_runs, analytics_v2_price_equivalences and
-- analytics_v2_owner_day_price for the trigger DDL, plus locks on the tables
-- the new foreign keys reference, under the runner's 5 s lock timeout and 30 s
-- statement timeout. Run only with the scheduled Jobs paused. No row is
-- inserted, updated or deleted; the precondition block reads ten tables, and
-- its owner-day check is one scan of analytics_v2_owner_day against the runs
-- primary key.
--
-- GRANTS. None. The migrate job re-grants DML on every table, and the new
-- functions stay PUBLIC-executable (as catalog_envelope_payload_text is), so
-- the runtime role can fire the identity triggers.

-- Preconditions (reads only). A false premise aborts the whole file.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM analytics_v2_runs WHERE manifest_version <> 1)
     OR EXISTS (SELECT 1 FROM analytics_v2_reprice_runs WHERE manifest_version <> 1)
     OR EXISTS (SELECT 1 FROM analytics_v2_owner_day WHERE manifest_version <> 1)
     OR EXISTS (SELECT 1 FROM analytics_v2_owner_day_price WHERE manifest_version <> 1)
     OR EXISTS (SELECT 1 FROM analytics_v2_published_daily WHERE manifest_version <> 1)
     OR EXISTS (SELECT 1 FROM analytics_v2_preview WHERE manifest_version <> 1)
     OR EXISTS (SELECT 1 FROM analytics_v2_price_equivalences WHERE manifest_version <> 1) THEN
    RAISE EXCEPTION 'analytics_v2_manifest_prices_unexpected_manifest' USING ERRCODE = 'P1005';
  END IF;
  IF EXISTS (SELECT 1 FROM analytics_v2_owner_day d
              WHERE d.kernel_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM analytics_v2_runs r
                                 WHERE r.run_id = d.run_id AND r.kernel_id = d.kernel_id
                                   AND r.manifest_version = d.manifest_version)) THEN
    RAISE EXCEPTION 'analytics_v2_manifest_prices_owner_day_run_unknown' USING ERRCODE = 'P1005';
  END IF;
  IF EXISTS (SELECT 1 FROM analytics_v2_reprice_runs r JOIN analytics_v2_kernels k ON k.kernel_id = r.kernel_id
              WHERE r.registry_sha256 <> k.price_registry_sha256)
     OR EXISTS (SELECT 1 FROM analytics_v2_price_equivalences e JOIN analytics_v2_kernels k ON k.kernel_id = e.kernel_id
              WHERE e.registry_sha256 <> k.price_registry_sha256) THEN
    RAISE EXCEPTION 'analytics_v2_manifest_prices_registry_unbound' USING ERRCODE = 'P1005';
  END IF;
END;
$$;

-- The digest and compat registry of one loaded catalog manifest, from its
-- stored envelope (the loader verified the signature and that compat.registrySha256
-- is the digest of the manifest's active cards). No row when not loaded.
CREATE FUNCTION analytics_v2_catalog_manifest_compat(catalog_version integer)
RETURNS TABLE (manifest_digest text, registry_sha256 text, registry_version text)
LANGUAGE sql STABLE SET search_path FROM CURRENT AS $$
  SELECT m.digest, p.payload #>> '{compat,registrySha256}', p.payload #>> '{compat,registryVersion}'
    FROM catalog_manifests m
    CROSS JOIN LATERAL (SELECT catalog_envelope_payload_text(m.envelope_text)::jsonb AS payload) AS p
   WHERE m.version = catalog_version
$$;

-- 1. A kernel bound to one catalog manifest (m >= 2).
CREATE TABLE analytics_v2_manifest_prices (
  kernel_id smallint NOT NULL REFERENCES analytics_v2_kernel_prices(kernel_id),
  manifest_version integer NOT NULL REFERENCES catalog_manifests(version) CHECK (manifest_version >= 2),
  manifest_digest char(64) NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  registry_sha256 char(64) NOT NULL CHECK (registry_sha256 ~ '^[0-9a-f]{64}$'),
  registry_version text NOT NULL CHECK (registry_version ~ '^[A-Za-z0-9._:-]{1,128}$'),
  cards_sha256 char(64) NOT NULL CHECK (cards_sha256 ~ '^[0-9a-f]{64}$'),
  cards integer NOT NULL CHECK (cards BETWEEN 1 AND 4096),
  projection_version text NOT NULL CHECK (projection_version ~ '^analytics-v2-price-input-v[1-9][0-9]{0,5}$'),
  catalog_delta text NOT NULL CHECK (catalog_delta = 'none'),
  registered_at timestamptz NOT NULL,
  PRIMARY KEY (kernel_id, manifest_version)
);

CREATE FUNCTION analytics_v2_manifest_prices_names_manifest()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM analytics_v2_catalog_manifest_compat(NEW.manifest_version) c
                  WHERE c.manifest_digest = NEW.manifest_digest
                    AND c.registry_sha256 = NEW.registry_sha256
                    AND c.registry_version = NEW.registry_version) THEN
    RAISE EXCEPTION 'analytics_v2_manifest_prices_manifest_mismatch' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER analytics_v2_manifest_prices_names_manifest
BEFORE INSERT ON analytics_v2_manifest_prices
FOR EACH ROW EXECUTE FUNCTION analytics_v2_manifest_prices_names_manifest();

-- 2. The cards a manifest identity prices with (the shared 0072 vocabulary).
CREATE TABLE analytics_v2_manifest_cards (
  kernel_id smallint NOT NULL,
  manifest_version integer NOT NULL,
  card_ref integer NOT NULL,
  card_id text NOT NULL,
  PRIMARY KEY (kernel_id, manifest_version, card_ref),
  UNIQUE (kernel_id, manifest_version, card_id),
  FOREIGN KEY (kernel_id, manifest_version) REFERENCES analytics_v2_manifest_prices(kernel_id, manifest_version),
  FOREIGN KEY (card_ref, card_id) REFERENCES analytics_v2_price_cards(card_ref, card_id)
);

-- 3. A manifest identity's pricing class (W1E).
CREATE TABLE analytics_v2_manifest_pricing_classes (
  kernel_id smallint NOT NULL,
  manifest_version integer NOT NULL,
  pricing_class_id integer NOT NULL REFERENCES analytics_v2_pricing_classes(pricing_class_id),
  registered_at timestamptz NOT NULL,
  PRIMARY KEY (kernel_id, manifest_version),
  FOREIGN KEY (kernel_id, manifest_version) REFERENCES analytics_v2_manifest_prices(kernel_id, manifest_version)
);
CREATE INDEX analytics_v2_manifest_pricing_classes_class ON analytics_v2_manifest_pricing_classes(pricing_class_id);

CREATE FUNCTION analytics_v2_manifest_pricing_class_matches_identity()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM analytics_v2_manifest_prices p
                   JOIN analytics_v2_pricing_classes c ON c.pricing_class_id = NEW.pricing_class_id
                  WHERE p.kernel_id = NEW.kernel_id AND p.manifest_version = NEW.manifest_version
                    AND p.cards_sha256 = c.cards_sha256 AND p.projection_version = c.projection_version) THEN
    RAISE EXCEPTION 'analytics_v2_manifest_pricing_class_mismatch' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER analytics_v2_manifest_pricing_class_matches_identity
BEFORE INSERT ON analytics_v2_manifest_pricing_classes
FOR EACH ROW EXECUTE FUNCTION analytics_v2_manifest_pricing_class_matches_identity();

-- Identity predicates (manifest 1 is the kernel's compiled identity).
CREATE FUNCTION analytics_v2_price_identity_registered(identity_kernel smallint, identity_manifest integer)
RETURNS boolean LANGUAGE sql STABLE SET search_path FROM CURRENT AS $$
  SELECT CASE WHEN identity_manifest = 1
    THEN EXISTS (SELECT 1 FROM analytics_v2_kernels k WHERE k.kernel_id = identity_kernel)
    ELSE EXISTS (SELECT 1 FROM analytics_v2_manifest_prices p
                  WHERE p.kernel_id = identity_kernel AND p.manifest_version = identity_manifest) END
$$;

CREATE FUNCTION analytics_v2_price_identity_registry(identity_kernel smallint, identity_manifest integer)
RETURNS text LANGUAGE sql STABLE SET search_path FROM CURRENT AS $$
  SELECT CASE WHEN identity_manifest = 1
    THEN (SELECT k.price_registry_sha256::text FROM analytics_v2_kernels k WHERE k.kernel_id = identity_kernel)
    ELSE (SELECT p.registry_sha256::text FROM analytics_v2_manifest_prices p
           WHERE p.kernel_id = identity_kernel AND p.manifest_version = identity_manifest) END
$$;

CREATE FUNCTION analytics_v2_price_identity_class(identity_kernel smallint, identity_manifest integer)
RETURNS integer LANGUAGE sql STABLE SET search_path FROM CURRENT AS $$
  SELECT CASE WHEN identity_manifest = 1
    THEN (SELECT c.pricing_class_id FROM analytics_v2_kernel_pricing_classes c WHERE c.kernel_id = identity_kernel)
    ELSE (SELECT c.pricing_class_id FROM analytics_v2_manifest_pricing_classes c
           WHERE c.kernel_id = identity_kernel AND c.manifest_version = identity_manifest) END
$$;

-- 4. Identity transitions (new writers record every transition here).
CREATE TABLE analytics_v2_price_transitions (
  transition_id integer PRIMARY KEY CHECK (transition_id > 0),
  from_kernel smallint NOT NULL REFERENCES analytics_v2_kernels(kernel_id),
  from_manifest integer NOT NULL CHECK (from_manifest >= 1),
  to_kernel smallint NOT NULL REFERENCES analytics_v2_kernel_prices(kernel_id),
  to_manifest integer NOT NULL CHECK (to_manifest >= 1),
  compute_equal boolean NOT NULL,
  proof_holds boolean NOT NULL,
  compatible boolean NOT NULL,
  cards_added integer CHECK (cards_added >= 0),
  cards_removed integer CHECK (cards_removed >= 0),
  cards_changed integer CHECK (cards_changed >= 0),
  owner_days integer NOT NULL CHECK (owner_days >= 1),
  events bigint NOT NULL CHECK (events >= 0),
  stale_owner_days integer NOT NULL CHECK (stale_owner_days BETWEEN 0 AND owner_days),
  proof_method smallint NOT NULL CHECK (proof_method IN (1, 2)),
  pricing_class_id integer REFERENCES analytics_v2_pricing_classes(pricing_class_id),
  sample_divisor integer CHECK (sample_divisor BETWEEN 1 AND 1000000),
  repriced_owner_days integer NOT NULL CHECK (repriced_owner_days BETWEEN 0 AND owner_days),
  repriced_events bigint NOT NULL CHECK (repriced_events >= 0),
  proof_run uuid NOT NULL REFERENCES analytics_v2_runs(run_id) DEFERRABLE INITIALLY DEFERRED,
  recorded_at timestamptz NOT NULL,
  CHECK (from_kernel < to_kernel OR (from_kernel = to_kernel AND from_manifest <> to_manifest)),
  CHECK (compatible = (compute_equal AND proof_holds)),
  CHECK ((cards_added IS NULL) = (cards_removed IS NULL) AND (cards_added IS NULL) = (cards_changed IS NULL)),
  CHECK (cards_added IS NOT NULL OR NOT compatible),
  CHECK ((proof_method = 2) = (pricing_class_id IS NOT NULL)),
  CHECK ((proof_method = 2) = (sample_divisor IS NOT NULL)),
  CHECK (proof_method = 1 OR proof_holds),
  CHECK (proof_method = 2 OR (repriced_owner_days = owner_days AND repriced_events = events))
);
CREATE INDEX analytics_v2_price_transitions_to ON analytics_v2_price_transitions(to_kernel, to_manifest);

-- The to-identity is registered; method 2 needs both identities in the stated
-- class and on one registry.
CREATE FUNCTION analytics_v2_price_transition_identities()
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
            IS DISTINCT FROM analytics_v2_price_identity_registry(NEW.to_kernel, NEW.to_manifest)) THEN
    RAISE EXCEPTION 'analytics_v2_price_transition_class_unproven' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER analytics_v2_price_transition_identities
BEFORE INSERT ON analytics_v2_price_transitions
FOR EACH ROW EXECUTE FUNCTION analytics_v2_price_transition_identities();

-- 5. The refresh runs whose owner-days a transition proved (revisit-safe coverage).
CREATE TABLE analytics_v2_price_transition_runs (
  transition_id integer NOT NULL REFERENCES analytics_v2_price_transitions(transition_id),
  run_id uuid NOT NULL,
  to_kernel smallint NOT NULL,
  to_manifest integer NOT NULL,
  owner_days integer NOT NULL CHECK (owner_days >= 1),
  PRIMARY KEY (transition_id, run_id),
  UNIQUE (to_kernel, to_manifest, run_id)
);

CREATE FUNCTION analytics_v2_price_transition_run_matches()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM analytics_v2_price_transitions t
                   JOIN analytics_v2_runs r ON r.run_id = NEW.run_id
                  WHERE t.transition_id = NEW.transition_id
                    AND t.to_kernel = NEW.to_kernel AND t.to_manifest = NEW.to_manifest
                    AND r.kernel_id = t.from_kernel AND r.manifest_version = t.from_manifest) THEN
    RAISE EXCEPTION 'analytics_v2_price_transition_run_mismatch' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER analytics_v2_price_transition_run_matches
BEFORE INSERT ON analytics_v2_price_transition_runs
FOR EACH ROW EXECUTE FUNCTION analytics_v2_price_transition_run_matches();

-- 6. Stale owner-days (owner-scoped): 1 card_changed, 2 repriced, 3 price_unknown.
CREATE TABLE analytics_v2_price_transition_stale (
  transition_id integer NOT NULL REFERENCES analytics_v2_price_transitions(transition_id),
  owner_digest text NOT NULL CHECK (owner_digest ~ '^[0-9a-f]{64}$'),
  day date NOT NULL,
  cause smallint NOT NULL CHECK (cause BETWEEN 1 AND 3),
  PRIMARY KEY (transition_id, owner_digest, day)
);
CREATE INDEX analytics_v2_price_transition_stale_owner ON analytics_v2_price_transition_stale(owner_digest);

-- Append-only: UPDATE, DELETE and TRUNCATE are refused on every new table.
CREATE TRIGGER analytics_v2_manifest_prices_append_only BEFORE UPDATE OR DELETE ON analytics_v2_manifest_prices
FOR EACH ROW EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_manifest_prices_no_truncate BEFORE TRUNCATE ON analytics_v2_manifest_prices
FOR EACH STATEMENT EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_manifest_cards_append_only BEFORE UPDATE OR DELETE ON analytics_v2_manifest_cards
FOR EACH ROW EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_manifest_cards_no_truncate BEFORE TRUNCATE ON analytics_v2_manifest_cards
FOR EACH STATEMENT EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_manifest_pricing_classes_append_only BEFORE UPDATE OR DELETE
ON analytics_v2_manifest_pricing_classes FOR EACH ROW EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_manifest_pricing_classes_no_truncate BEFORE TRUNCATE
ON analytics_v2_manifest_pricing_classes FOR EACH STATEMENT EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_price_transitions_append_only BEFORE UPDATE OR DELETE ON analytics_v2_price_transitions
FOR EACH ROW EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_price_transitions_no_truncate BEFORE TRUNCATE ON analytics_v2_price_transitions
FOR EACH STATEMENT EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_price_transition_runs_append_only BEFORE UPDATE OR DELETE
ON analytics_v2_price_transition_runs FOR EACH ROW EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_price_transition_runs_no_truncate BEFORE TRUNCATE
ON analytics_v2_price_transition_runs FOR EACH STATEMENT EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_price_transition_stale_append_only BEFORE UPDATE OR DELETE
ON analytics_v2_price_transition_stale FOR EACH ROW EXECUTE FUNCTION analytics_v2_price_append_only();
CREATE TRIGGER analytics_v2_price_transition_stale_no_truncate BEFORE TRUNCATE
ON analytics_v2_price_transition_stale FOR EACH STATEMENT EXECUTE FUNCTION analytics_v2_price_append_only();

-- 7. Guards on existing tables.
CREATE OR REPLACE FUNCTION analytics_v2_owner_day_price_matches_owner_day()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'analytics_v2_owner_day_price_immutable' USING ERRCODE = 'P1005';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM analytics_v2_owner_day d
                  WHERE d.owner_digest = NEW.owner_digest AND d.day = NEW.day AND d.daily IS NOT NULL
                    AND d.run_id = NEW.run_id AND d.kernel_id = NEW.kernel_id
                    AND d.manifest_version = NEW.manifest_version) THEN
    RAISE EXCEPTION 'analytics_v2_owner_day_price_without_daily_values' USING ERRCODE = 'P1005';
  END IF;
  IF NOT analytics_v2_price_identity_registered(NEW.kernel_id, NEW.manifest_version) THEN
    RAISE EXCEPTION 'analytics_v2_price_identity_unregistered' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION analytics_v2_run_price_identity_registered()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NEW.kernel_id IS NOT NULL
     AND NOT analytics_v2_price_identity_registered(NEW.kernel_id, NEW.manifest_version) THEN
    RAISE EXCEPTION 'analytics_v2_price_identity_unregistered' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER analytics_v2_runs_price_identity BEFORE INSERT ON analytics_v2_runs
FOR EACH ROW EXECUTE FUNCTION analytics_v2_run_price_identity_registered();

-- A reprice run and an equivalence name a registered identity and exactly its registry.
CREATE FUNCTION analytics_v2_reprice_identity_registry()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NOT analytics_v2_price_identity_registered(NEW.kernel_id, NEW.manifest_version)
     OR analytics_v2_price_identity_registry(NEW.kernel_id, NEW.manifest_version) IS DISTINCT FROM NEW.registry_sha256::text THEN
    RAISE EXCEPTION 'analytics_v2_price_identity_registry_mismatch' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER analytics_v2_reprice_runs_price_identity BEFORE INSERT ON analytics_v2_reprice_runs
FOR EACH ROW EXECUTE FUNCTION analytics_v2_reprice_identity_registry();
CREATE TRIGGER analytics_v2_price_equivalences_price_identity BEFORE INSERT ON analytics_v2_price_equivalences
FOR EACH ROW EXECUTE FUNCTION analytics_v2_reprice_identity_registry();
