-- A refused historical activation may hold a prefix while a separately
-- negotiated proposal considers later days. This is advisory state only.
-- It never grants write authority or proves that any day was activated.
CREATE TABLE telemetry_v12_activation_holds (
  participant_id text NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  device_id text NOT NULL REFERENCES device_credentials(id) ON DELETE CASCADE,
  held_through_day date NOT NULL,
  refused_manifest_digest text NOT NULL CHECK (refused_manifest_digest ~ '^[0-9a-f]{64}$'),
  refused_evidence_digest text NOT NULL CHECK (refused_evidence_digest ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (participant_id, device_id)
);

CREATE INDEX telemetry_v12_activation_holds_device
  ON telemetry_v12_activation_holds(device_id);
