-- Admit classification-correction-v2 alongside the existing v1 links.
--
-- V2 replaces the compiled reviewed-id list with the wire grammar. Intake
-- writes a v2 link only when v1 refuses and the target is a Codex model of
-- the pinned catalog manifest. Readers re-prove each link under its method.
--
-- CONTRACT (drop + add-constraint). The existing 0076 check must have its
-- exact original definition. Every existing v1 row and v1 write remains
-- valid. Readers without v2 support refuse v2 links for that owner.
-- The ALTER takes ACCESS EXCLUSIVE and validates the replacement check
-- against existing rows. Run within the migration runner's lock and statement
-- timeouts, with scheduled writers paused and after rehearsing on a copy.
DO $$
DECLARE definition text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO definition FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'telemetry_classification_correction_links'::regclass
     AND c.conname = 'telemetry_classification_correction_links_method_version_check'
     AND c.contype = 'c';
  IF definition IS DISTINCT FROM 'CHECK ((method_version = ''classification-correction-v1''::text))' THEN
    RAISE EXCEPTION 'classification_correction_method_check_unexpected' USING ERRCODE = 'P1005';
  END IF;
END;
$$;

ALTER TABLE telemetry_classification_correction_links
  DROP CONSTRAINT telemetry_classification_correction_links_method_version_check,
  ADD CONSTRAINT telemetry_classification_correction_links_method_version_check
    CHECK (method_version IN ('classification-correction-v1', 'classification-correction-v2'));
