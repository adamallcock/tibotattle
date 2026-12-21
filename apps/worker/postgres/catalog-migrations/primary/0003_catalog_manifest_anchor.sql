-- Allow the first signed catalog to be the reviewed v3 anchor. Versions 1 and
-- 2 are historical unsigned payloads. Their digests remain in the v3 payload.
-- The original previous_version continues to match the signed payload.
ALTER TABLE catalog_manifests DROP CONSTRAINT catalog_manifests_previous_version_fkey;
ALTER TABLE catalog_manifests ADD COLUMN previous_loaded_version integer
  GENERATED ALWAYS AS (
    CASE WHEN version = 3 AND digest = '4deb6a24d3800f16a6b58ef0237fbed96a61f408e9f4bb92ff133fb31bbd365b'
      THEN NULL ELSE previous_version END
  ) STORED;
ALTER TABLE catalog_manifests ADD CONSTRAINT catalog_manifests_previous_loaded_version_fkey
  FOREIGN KEY (previous_loaded_version) REFERENCES catalog_manifests (version);

-- Version 1 denotes the compiled catalog of the running kernel. It remains
-- selectable for rollback even when the signed v3 anchor was loaded first.
ALTER TABLE catalog_pin_events DROP CONSTRAINT catalog_pin_events_version_fkey;
ALTER TABLE catalog_pin_events ADD COLUMN loaded_version integer
  GENERATED ALWAYS AS (CASE WHEN version = 1 THEN NULL ELSE version END) STORED;
ALTER TABLE catalog_pin_events ADD CONSTRAINT catalog_pin_events_loaded_version_fkey
  FOREIGN KEY (loaded_version) REFERENCES catalog_manifests (version);

CREATE OR REPLACE FUNCTION catalog_manifests_continuity()
RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
DECLARE
  held_version integer;
  held_digest text;
  held_activate_at timestamptz;
BEGIN
  SELECT version, digest, activate_at INTO held_version, held_digest, held_activate_at
    FROM catalog_manifests ORDER BY version DESC LIMIT 1;
  IF held_version IS NULL THEN
    IF (
      (NEW.version = 1 AND NEW.digest = 'da55288b83bbc6d012a3c087dc82db05000dfaa9c4570e73c0a74d279deec941')
      OR (NEW.version = 3 AND NEW.digest = '4deb6a24d3800f16a6b58ef0237fbed96a61f408e9f4bb92ff133fb31bbd365b'
        AND NEW.previous_version = 2
        AND NEW.previous_digest = '4812245af93041031901f29dc17270d9e4be0f151f8dd9f2c637049bf89ae8b5')
    ) IS NOT TRUE THEN
      RAISE EXCEPTION 'catalog_manifests_version_gap' USING ERRCODE = 'P1005';
    END IF;
  ELSIF NEW.version <= held_version THEN
    RAISE EXCEPTION 'catalog_manifests_version_regression' USING ERRCODE = 'P1005';
  ELSIF NEW.version <> held_version + 1 THEN
    RAISE EXCEPTION 'catalog_manifests_version_gap' USING ERRCODE = 'P1005';
  ELSIF NEW.previous_digest IS DISTINCT FROM held_digest THEN
    RAISE EXCEPTION 'catalog_manifests_chain_mismatch' USING ERRCODE = 'P1005';
  ELSIF NEW.activate_at < held_activate_at THEN
    RAISE EXCEPTION 'catalog_manifests_activation_regression' USING ERRCODE = 'P1005';
  END IF;
  RETURN NEW;
END;
$$;
