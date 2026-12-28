-- Keep the last explicitly registered variant for a device and day. The
-- referenced manifest remains immutable, and registration alone grants no
-- activation authority. Existing manifests are deliberately not backfilled.
CREATE TABLE telemetry_v12_day_registrations (
  participant_id text NOT NULL,
  device_id text NOT NULL,
  chunk_day date NOT NULL,
  manifest_digest text NOT NULL,
  PRIMARY KEY (participant_id, device_id, chunk_day),
  FOREIGN KEY (participant_id, device_id, chunk_day, manifest_digest)
    REFERENCES telemetry_v12_day_manifests(participant_id, device_id, chunk_day, manifest_digest)
    ON DELETE CASCADE
);
