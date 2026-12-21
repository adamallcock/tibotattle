-- A public aggregate can remain equal while its per-owner inputs change.
-- Keep the historical forward-only fence and require a completed, matching
-- publication receipt plus a changed stamp or actual new owner evidence for
-- an equal-digest revision. Owner rows and the run are written after the head
-- in the same transaction, so the evidence check is deferred until commit.
DO $$
BEGIN
  IF (SELECT pg_catalog.md5(p.prosrc)
        FROM pg_catalog.pg_proc p
       WHERE p.oid = pg_catalog.to_regprocedure('analytics_v2_published_daily_forward_only()'))
       IS DISTINCT FROM '36d5b477211584c760b2d4be310ac46a'
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = pg_catalog.to_regclass('analytics_v2_published_daily')
          AND t.tgname = 'analytics_v2_published_daily_forward_only'
          AND t.tgfoid = pg_catalog.to_regprocedure('analytics_v2_published_daily_forward_only()')
          AND t.tgtype = 27 AND t.tgenabled = 'O' AND NOT t.tgisinternal
     ) THEN
    RAISE EXCEPTION 'analytics_v2_daily_catalog_guard_premise_unexpected' USING ERRCODE = 'P1005';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION analytics_v2_published_daily_forward_only()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'analytics_v2_published_daily_no_delete' USING ERRCODE = 'P1005';
  END IF;
  IF NEW.day IS DISTINCT FROM OLD.day OR NEW.revision <= OLD.revision
      OR (NEW.payload_sha256 = OLD.payload_sha256 AND NEW.run_id IS NOT DISTINCT FROM OLD.run_id) THEN
    RAISE EXCEPTION 'analytics_v2_published_daily_forward_only' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION analytics_v2_daily_equal_payload_evidence()
RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM analytics_v2_runs r
     WHERE r.run_id = NEW.run_id AND r.state = 'complete'
       AND r.kernel_id = NEW.kernel_id AND r.manifest_version = NEW.manifest_version
       AND (r.publication -> 'published') ? to_char(NEW.day, 'YYYY-MM-DD')
  ) THEN
    RAISE EXCEPTION 'analytics_v2_daily_publication_receipt_missing' USING ERRCODE = 'P1005';
  END IF;
  IF NEW.kernel_id IS NOT DISTINCT FROM OLD.kernel_id
     AND NEW.manifest_version IS NOT DISTINCT FROM OLD.manifest_version
     AND NOT EXISTS (
       SELECT 1 FROM analytics_v2_daily_contributions c
       LEFT JOIN analytics_v2_daily_contributions prior
         ON prior.day = c.day AND prior.owner_digest = c.owner_digest AND prior.version = c.version - 1
       LEFT JOIN analytics_v2_contribution_price_inputs p
         ON p.day = c.day AND p.owner_digest = c.owner_digest AND p.version = c.version
       LEFT JOIN analytics_v2_contribution_price_inputs prior_p
         ON prior_p.day = c.day AND prior_p.owner_digest = c.owner_digest AND prior_p.version = c.version - 1
       WHERE c.day = NEW.day AND c.run_id = NEW.run_id AND c.first_revision = NEW.revision
         AND c.kernel_id = NEW.kernel_id AND c.manifest_version = NEW.manifest_version
         AND (c.version = 1 OR (prior.version IS NOT NULL AND (
           (c.values_sha256, c.devices) IS DISTINCT FROM (prior.values_sha256, prior.devices)
           OR (p.inputs_sha256 IS NOT NULL AND p.inputs_sha256 IS DISTINCT FROM prior_p.inputs_sha256)
         )))
     ) THEN
    RAISE EXCEPTION 'analytics_v2_daily_changed_owner_evidence_missing' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER analytics_v2_daily_equal_payload_evidence
AFTER UPDATE ON analytics_v2_published_daily
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
WHEN (OLD.payload_sha256 = NEW.payload_sha256)
EXECUTE FUNCTION analytics_v2_daily_equal_payload_evidence();
