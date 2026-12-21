-- A pin and its reviewed affected days are recorded in the same transaction.
-- Completion is append-only and occurs only after the replacement is published.
CREATE TABLE catalog_recompute_days (
  event_no bigint NOT NULL REFERENCES catalog_pin_events(event_no),
  day date NOT NULL CHECK (day BETWEEN DATE '2000-01-01' AND DATE '9999-12-31'),
  PRIMARY KEY (event_no, day)
);

CREATE TABLE catalog_recompute_completions (
  event_no bigint NOT NULL,
  day date NOT NULL,
  run_id uuid NOT NULL REFERENCES analytics_v2_runs(run_id) DEFERRABLE INITIALLY DEFERRED,
  completed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (event_no, day),
  FOREIGN KEY (event_no, day) REFERENCES catalog_recompute_days(event_no, day)
);

CREATE TABLE catalog_recompute_attempts (
  event_no bigint NOT NULL,
  day date NOT NULL,
  run_id uuid NOT NULL REFERENCES analytics_v2_runs(run_id) DEFERRABLE INITIALLY DEFERRED,
  attempted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (event_no, day, run_id),
  FOREIGN KEY (event_no, day) REFERENCES catalog_recompute_days(event_no, day)
);
CREATE INDEX catalog_recompute_attempts_day ON catalog_recompute_attempts(event_no, day, attempted_at DESC);

-- An unchanged head can serve under the replayed identity only while its
-- exact revision and saved-source fingerprint remain unchanged.
CREATE TABLE catalog_recompute_equivalences (
  event_no bigint NOT NULL,
  day date NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  exclusions_sha256 text NOT NULL CHECK (exclusions_sha256 ~ '^[0-9a-f]{64}$'),
  registry_sha256 text NOT NULL CHECK (registry_sha256 ~ '^[0-9a-f]{64}$'),
  pricing_method_version text NOT NULL CHECK (pricing_method_version ~ '^[A-Za-z0-9._:-]{1,64}$'),
  run_id uuid NOT NULL REFERENCES analytics_v2_runs(run_id),
  PRIMARY KEY (event_no, day),
  FOREIGN KEY (event_no, day) REFERENCES catalog_recompute_completions(event_no, day)
);

CREATE TABLE catalog_public_disclosures (
  event_no bigint PRIMARY KEY REFERENCES catalog_pin_events(event_no),
  -- Version 1 is the compiled catalog and need not have a stored manifest.
  manifest_version integer NOT NULL CHECK (manifest_version >= 1),
  loaded_version integer GENERATED ALWAYS AS (
    CASE WHEN manifest_version = 1 THEN NULL ELSE manifest_version END
  ) STORED REFERENCES catalog_manifests(version),
  report_sha256 text NOT NULL CHECK (report_sha256 ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind = 'historical_catalog_correction'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- A disclosure names the effective catalog of its exact pin event. Explicit
-- pins name it directly. latest_verified selects only active legacy versions,
-- falling back to the compiled catalog when none is active.
CREATE FUNCTION catalog_public_disclosure_names_pin() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  pin_mode text;
  pin_version integer;
  pin_set_at timestamptz;
  effective_version integer;
BEGIN
  SELECT mode, version, set_at INTO pin_mode, pin_version, pin_set_at
    FROM catalog_pin_events WHERE event_no = NEW.event_no;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'catalog_public_disclosure_pin_missing' USING ERRCODE = 'P1005';
  END IF;
  IF pin_mode = 'latest_verified' THEN
    SELECT COALESCE(max(version), 1) INTO effective_version FROM catalog_manifests
     WHERE version < 3 AND activate_at <= pin_set_at;
  ELSE
    effective_version := pin_version;
  END IF;
  IF NEW.manifest_version IS DISTINCT FROM effective_version THEN
    RAISE EXCEPTION 'catalog_public_disclosure_pin_mismatch' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER catalog_public_disclosures_names_pin BEFORE INSERT ON catalog_public_disclosures
FOR EACH ROW EXECUTE FUNCTION catalog_public_disclosure_names_pin();

CREATE TRIGGER catalog_recompute_days_append_only BEFORE UPDATE OR DELETE ON catalog_recompute_days
FOR EACH ROW EXECUTE FUNCTION catalog_append_only();
CREATE TRIGGER catalog_recompute_days_no_truncate BEFORE TRUNCATE ON catalog_recompute_days
FOR EACH STATEMENT EXECUTE FUNCTION catalog_append_only();
CREATE TRIGGER catalog_recompute_completions_append_only BEFORE UPDATE OR DELETE ON catalog_recompute_completions
FOR EACH ROW EXECUTE FUNCTION catalog_append_only();
CREATE TRIGGER catalog_recompute_completions_no_truncate BEFORE TRUNCATE ON catalog_recompute_completions
FOR EACH STATEMENT EXECUTE FUNCTION catalog_append_only();
CREATE TRIGGER catalog_recompute_attempts_append_only BEFORE UPDATE OR DELETE ON catalog_recompute_attempts
FOR EACH ROW EXECUTE FUNCTION catalog_append_only();
CREATE TRIGGER catalog_recompute_attempts_no_truncate BEFORE TRUNCATE ON catalog_recompute_attempts
FOR EACH STATEMENT EXECUTE FUNCTION catalog_append_only();
CREATE TRIGGER catalog_recompute_equivalences_append_only BEFORE UPDATE OR DELETE ON catalog_recompute_equivalences
FOR EACH ROW EXECUTE FUNCTION catalog_append_only();
CREATE TRIGGER catalog_recompute_equivalences_no_truncate BEFORE TRUNCATE ON catalog_recompute_equivalences
FOR EACH STATEMENT EXECUTE FUNCTION catalog_append_only();
CREATE TRIGGER catalog_public_disclosures_append_only BEFORE UPDATE OR DELETE ON catalog_public_disclosures
FOR EACH ROW EXECUTE FUNCTION catalog_append_only();
CREATE TRIGGER catalog_public_disclosures_no_truncate BEFORE TRUNCATE ON catalog_public_disclosures
FOR EACH STATEMENT EXECUTE FUNCTION catalog_append_only();
