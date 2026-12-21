-- Permit a new catalog stamp on an unchanged performance payload.
--
-- The 0079 head is keyed by period and speed. Its revision must advance on
-- every update. A repeated payload under the same manifest remains a no-op
-- and is refused here. A changed manifest can legitimately leave the payload
-- unchanged, for example after a catalog change outside this cohort.
-- Existing heads and all historical migrations remain untouched.
DO $$
BEGIN
  IF (SELECT pg_catalog.md5(p.prosrc)
        FROM pg_catalog.pg_proc p
       WHERE p.oid = pg_catalog.to_regprocedure('analytics_v2_published_performance_forward_only()'))
       IS DISTINCT FROM '432186fb364ffb544f8dcfb695a45d17'
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_trigger t
        WHERE t.tgrelid = pg_catalog.to_regclass('analytics_v2_published_performance')
          AND t.tgname = 'analytics_v2_published_performance_forward_only'
          AND t.tgfoid = pg_catalog.to_regprocedure('analytics_v2_published_performance_forward_only()')
          AND t.tgtype = 27 AND t.tgenabled = 'O' AND NOT t.tgisinternal
     ) THEN
    RAISE EXCEPTION 'analytics_v2_performance_catalog_stamp_premise_unexpected' USING ERRCODE = 'P1005';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION analytics_v2_published_performance_forward_only() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'analytics_v2_published_performance_no_delete' USING ERRCODE = 'P1005';
  END IF;
  IF NEW.period IS DISTINCT FROM OLD.period
      OR NEW.speed_mode IS DISTINCT FROM OLD.speed_mode
      OR NEW.revision <= OLD.revision
      OR (NEW.payload_sha256 = OLD.payload_sha256
          AND NEW.manifest_version IS NOT DISTINCT FROM OLD.manifest_version) THEN
    RAISE EXCEPTION 'analytics_v2_published_performance_forward_only' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;
