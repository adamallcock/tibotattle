-- Separate, explicit operator provisioning after the reviewed migrations.
-- Run as the schema owner in a transaction with local settings as described in
-- docs/runbooks/2026-12-21-hosted-catalog-activation.md. No role is created
-- here. No credentials are supplied and no existing grants are revoked.
SET LOCAL search_path = pg_catalog;
DO $policy$
DECLARE
  target text := pg_catalog.current_setting('tibotattle.catalog_schema', true);
  proposed text := pg_catalog.current_setting('tibotattle.catalog_operator', true);
  runtime_name text := pg_catalog.current_setting('tibotattle.catalog_runtime', true);
  account oid;
  runtime_id oid;
  owner_id oid;
  scope oid;
  relation record;
  readable_columns text[];
  controls constant text[] := ARRAY[
    'catalog_manifests', 'catalog_cards', 'catalog_card_retractions', 'catalog_pin_events',
    'catalog_recompute_days', 'catalog_public_disclosures'
  ];
  -- Match lockCatalogShadowSources, including historical relations when present.
  evidence constant text[] := ARRAY[
    'accountless_enrollment_ledger', 'accountless_upload_owners', 'accountless_v12_device_authorizations',
    'community_aggregate_exclusions', 'community_public_source_owners', 'device_credentials', 'participants',
    'storage_owner_erasure_receipts', 'storage_owner_revisions', 'storage_source_state', 'storage_v11_event_sources', 'storage_v11_owner_links',
    'storage_v12_event_sources', 'telemetry_classification_correction_links', 'telemetry_contributions',
    'telemetry_usage_correction_facts', 'telemetry_usage_correction_history', 'telemetry_usage_correction_runtime',
    'telemetry_v1_chunks', 'telemetry_v11_chunks', 'telemetry_v11_day_manifests', 'telemetry_v11_domain_days',
    'telemetry_v11_domain_heads', 'telemetry_v11_domains', 'telemetry_v12_chunks', 'telemetry_v12_day_manifests',
    'telemetry_v12_device_capabilities', 'telemetry_v12_domain_days', 'telemetry_v12_domain_heads', 'telemetry_v12_domains',
    'telemetry_v12_runtime', 'telemetry_v12_typed_attributions', 'telemetry_v12_typed_quota',
    'telemetry_v12_typed_records', 'telemetry_v12_typed_runtime', 'telemetry_v12_typed_session_tools',
    'telemetry_v12_typed_usage', 'typed_telemetry_attributions', 'typed_telemetry_chunks',
    'typed_telemetry_devices', 'typed_telemetry_dictionary', 'typed_telemetry_identifiers',
    'typed_telemetry_manifests', 'typed_telemetry_namespaces', 'typed_telemetry_owner_memberships',
    'typed_telemetry_owner_occurrence', 'typed_telemetry_quota', 'typed_telemetry_quota_dimensions',
    'typed_telemetry_records', 'typed_telemetry_session_tools', 'typed_telemetry_usage', 'typed_v11_admission_state',
    'typed_v11_chunk_allocations', 'typed_v11_manifest_memberships', 'typed_v11_record_proofs',
    'typed_v1_admission_state', 'typed_v1_event_sources', 'typed_v1_record_admissions',
    'analytics_v2_published_daily', 'analytics_v2_daily_owner_sets',
    'analytics_v2_daily_contributions', 'analytics_v2_daily_owner_set_bootstrap', 'analytics_v2_preview'
  ];
  status_tables constant text[] := ARRAY['catalog_recompute_completions', 'catalog_recompute_attempts'];
  found_controls integer := 0;
BEGIN
  PERFORM pg_catalog.set_config('search_path', 'pg_catalog', true);
  IF pg_catalog.version() !~ '^PostgreSQL 17([.]| )'
      OR current_database() IS DISTINCT FROM current_setting('tibotattle.catalog_database', true)
      OR target IS NULL OR target !~ '^[a-z_][a-z_0-9]{0,62}$'
      OR target LIKE 'pg\_%' OR target = 'information_schema'
      OR proposed IS NULL OR runtime_name IS NULL OR proposed = runtime_name THEN
    RAISE EXCEPTION 'CATALOG_GRANT_TARGET_INVALID';
  END IF;
  -- Cloud SQL usernames can contain @, dots and hyphens. Resolve the exact
  -- role name without parsing the name as a SQL identifier.
  SELECT oid INTO owner_id FROM pg_roles WHERE rolname = current_user;
  SELECT oid INTO scope FROM pg_namespace WHERE nspname::text=target AND nspowner=owner_id;
  SELECT oid INTO account FROM pg_roles WHERE rolname::text=proposed
    AND left(rolname::text, 3) <> 'pg_' AND rolname::text <> 'cloudsqlsuperuser' AND NOT
    (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls);
  SELECT oid INTO runtime_id FROM pg_roles WHERE rolname::text=runtime_name AND NOT rolsuper;
  IF scope IS NULL OR account IS NULL OR runtime_id IS NULL
      OR pg_has_role(account, runtime_id, 'MEMBER') OR pg_has_role(runtime_id, account, 'MEMBER')
      OR pg_has_role(account, owner_id, 'MEMBER')
      OR has_database_privilege(account, current_database(), 'CREATE')
      OR has_schema_privilege(account, scope, 'CREATE,USAGE WITH GRANT OPTION')
      OR has_database_privilege(account, current_database(), 'CREATE WITH GRANT OPTION,CONNECT WITH GRANT OPTION,TEMPORARY WITH GRANT OPTION')
      OR NOT has_schema_privilege(runtime_id, scope, 'USAGE') THEN
    RAISE EXCEPTION 'CATALOG_GRANT_ROLE_INVALID';
  END IF;
  -- ADMIN OPTION can expand authority even when SET and INHERIT are disabled.
  IF EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.admin_option
      AND (m.member = account OR pg_has_role(account, m.member, 'MEMBER'))) THEN
    RAISE EXCEPTION 'CATALOG_GRANT_ROLE_INVALID';
  END IF;
  -- SET ROLE can expose privileges that are absent from the account's
  -- inherited posture. Permit ordinary memberships only when every reachable
  -- role has no elevated attributes or access to the target schema.
  IF EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.oid <> account AND (pg_has_role(account, r.oid, 'SET') OR pg_has_role(account, r.oid, 'USAGE'))
       AND (left(r.rolname::text, 3) = 'pg_' OR r.rolname::text = 'cloudsqlsuperuser' OR r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
         OR pg_has_role(r.oid, owner_id, 'MEMBER')
         OR has_database_privilege(r.oid, current_database(), 'CREATE,CONNECT WITH GRANT OPTION,TEMPORARY WITH GRANT OPTION')
         OR has_schema_privilege(r.oid, scope, 'USAGE,CREATE')
         OR EXISTS (
           SELECT 1 FROM pg_class c WHERE c.relnamespace = scope
             AND ((c.relkind IN ('r','p','v','m','f') AND
                   (has_any_column_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
                     OR has_table_privilege(r.oid, c.oid, 'DELETE,TRUNCATE,TRIGGER,MAINTAIN')))
               OR (c.relkind = 'S' AND has_sequence_privilege(r.oid, c.oid, 'SELECT,USAGE,UPDATE')))
         )
         OR EXISTS (
           SELECT 1 FROM pg_proc p WHERE p.pronamespace = scope
             AND has_function_privilege(r.oid, p.oid, 'EXECUTE')
             AND (p.prosecdef OR has_function_privilege(r.oid, p.oid, 'EXECUTE WITH GRANT OPTION')
               OR NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
                               WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'))
         ))
  ) THEN
    RAISE EXCEPTION 'CATALOG_GRANT_ROLE_INVALID';
  END IF;
  -- Non-public routines and security-definer routines are outside the
  -- operator's contract, including grants inherited through another role.
  IF EXISTS (
    SELECT 1 FROM pg_proc p
     WHERE p.pronamespace = scope
       AND has_function_privilege(account, p.oid, 'EXECUTE')
       AND (p.prosecdef OR has_function_privilege(account, p.oid, 'EXECUTE WITH GRANT OPTION')
         OR NOT EXISTS (
           SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
            WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'))
  ) THEN
    RAISE EXCEPTION 'CATALOG_GRANT_FUNCTION_INVALID';
  END IF;
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', target, proposed);
  FOR relation IN
    SELECT oid, relname::text AS name, relkind FROM pg_class
    WHERE relnamespace=scope AND relkind IN ('r','p','v','m','f','S') ORDER BY relname
  LOOP
    IF relation.relkind='S' THEN
      IF has_sequence_privilege(account, relation.oid, 'SELECT,USAGE,UPDATE') THEN
        RAISE EXCEPTION 'CATALOG_GRANT_SEQUENCE_INVALID';
      END IF;
      CONTINUE;
    END IF;

    IF relation.name=ANY(controls) THEN
      IF relation.relkind <> 'r' OR NOT has_table_privilege(runtime_id, relation.oid, 'SELECT')
          OR has_any_column_privilege(runtime_id, relation.oid, 'INSERT,UPDATE')
          OR has_table_privilege(runtime_id, relation.oid, 'DELETE,TRUNCATE,TRIGGER,REFERENCES') THEN
        RAISE EXCEPTION 'CATALOG_GRANT_RUNTIME_INVALID';
      END IF;
      found_controls := found_controls + 1;
      EXECUTE format('GRANT SELECT, INSERT ON %I.%I TO %I', target, relation.name, proposed);
    ELSIF relation.name=ANY(status_tables) OR relation.name=ANY(evidence) THEN
      -- The source reader needs authorization state, never credential material.
      readable_columns := CASE relation.name
        WHEN 'participants' THEN ARRAY['id','state','owner_kind']
        WHEN 'device_credentials' THEN ARRAY['id','participant_id','authority_kind','state',
          'accountless_enrollment_device_id','expires_at']
        WHEN 'accountless_enrollment_ledger' THEN ARRAY['device_id','state','expires_at']
        ELSE NULL END;
      IF readable_columns IS NULL THEN
        EXECUTE format('GRANT SELECT ON %I.%I TO %I', target, relation.name, proposed);
      ELSE
        EXECUTE format('GRANT SELECT (%s) ON %I.%I TO %I',
          array_to_string(readable_columns, ','), target, relation.name, proposed);
        IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid=relation.oid AND attnum>0 AND NOT attisdropped
            AND has_column_privilege(account, relation.oid, attnum, 'SELECT') <> (attname=ANY(readable_columns))) THEN
          RAISE EXCEPTION 'CATALOG_GRANT_COLUMNS_INVALID';
        END IF;
      END IF;
    ELSIF has_any_column_privilege(account, relation.oid, 'SELECT') THEN
      RAISE EXCEPTION 'CATALOG_GRANT_READ_INVALID';
    END IF;
    -- PostgreSQL 17 requires MAINTAIN for SHARE / SHARE ROW EXCLUSIVE
    -- without UPDATE, DELETE or TRUNCATE. The cohort view is never locked.
    IF relation.relkind IN ('r','p') AND (relation.name=ANY(evidence)
        OR relation.name IN ('catalog_manifests','catalog_cards','catalog_card_retractions','catalog_pin_events')) THEN
      EXECUTE format('GRANT MAINTAIN ON %I.%I TO %I', target, relation.name, proposed);
    ELSIF has_table_privilege(account, relation.oid, 'MAINTAIN') THEN
      RAISE EXCEPTION 'CATALOG_GRANT_LOCK_INVALID';
    END IF;
    IF has_table_privilege(account, relation.oid, 'MAINTAIN WITH GRANT OPTION')
        OR has_any_column_privilege(account, relation.oid, 'UPDATE,REFERENCES')
        OR has_table_privilege(account, relation.oid, 'DELETE,TRUNCATE,TRIGGER')
        OR has_any_column_privilege(account, relation.oid, 'INSERT') <> (relation.name=ANY(controls))
        OR has_any_column_privilege(account, relation.oid, 'INSERT WITH GRANT OPTION,SELECT WITH GRANT OPTION') THEN
      RAISE EXCEPTION 'CATALOG_GRANT_WRITE_INVALID';
    END IF;
  END LOOP;
  IF found_controls <> cardinality(controls) THEN RAISE EXCEPTION 'CATALOG_GRANT_SCHEMA_INCOMPLETE'; END IF;
END
$policy$;
