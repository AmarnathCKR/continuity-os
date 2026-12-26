-- Up Migration

-- Contracts (ADR-0013), contract evaluation (ADR-0014) and the evaluator's database role (ADR-0014,
-- section 12). `make db-bootstrap` creates continuityos_evaluator before this runs.

------------------------------------------------------------------------------------------------------
-- Contracts and versions (ADR-0013, sections 5 and 6)
------------------------------------------------------------------------------------------------------

-- A contract is its project and metadata.name. Its target is resolved when it is created and never
-- changes: a different target is a different contract. Drafts may then be invalid, but publishing
-- checks that a version still names this target (task 04).
CREATE TABLE continuityos.contracts (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  project_id uuid NOT NULL,
  system_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  name text NOT NULL CHECK (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(name) <= 63),
  process text NOT NULL CHECK (process ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(process) <= 63),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, project_id, name),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, project_id, system_id)
    REFERENCES continuityos.systems (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, system_id, environment_id)
    REFERENCES continuityos.environments (tenant_id, system_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES continuityos.memberships (tenant_id, user_id)
);

-- Contracts may target sandbox, development and test environments only (ADR-0013, section 6), so
-- that no mistake in the API has another environment's events evaluated.
CREATE FUNCTION continuityos.contracts_target_kind() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM continuityos.environments AS e
    WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.environment_id
      AND e.kind IN ('sandbox', 'development', 'test')
  ) THEN
    RAISE EXCEPTION 'a contract may target sandbox, development and test environments only'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER contracts_target_kind BEFORE INSERT ON continuityos.contracts
  FOR EACH ROW EXECUTE FUNCTION continuityos.contracts_target_kind();

-- One row per version. A draft can change; a published version cannot, whatever the role.
CREATE TABLE continuityos.contract_versions (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  contract_id uuid NOT NULL,
  version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'published')),
  -- Each save of a draft needs the revision it read, so two editors cannot overwrite each other.
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  -- The author's text, as written. At most 64 KiB, as the parser accepts.
  source text NOT NULL CHECK (octet_length(source) <= 65536),
  -- The normalized form and its checksum. A draft that does not validate has neither.
  document jsonb CHECK (jsonb_typeof(document) = 'object'),
  checksum text CHECK (checksum ~ '^[0-9a-f]{64}$'),
  schema_version text NOT NULL DEFAULT 'continuityos.io/v1alpha1'
    CHECK (schema_version = 'continuityos.io/v1alpha1'),
  change_summary text CHECK (char_length(change_summary) BETWEEN 1 AND 500),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- The last author of the draft.
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Set when the version is published, by the trigger below.
  published_by uuid,
  published_at timestamptz,
  effective_at timestamptz,
  reviewer_note text CHECK (char_length(reviewer_note) BETWEEN 1 AND 1000),
  UNIQUE (tenant_id, contract_id, version),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, contract_id) REFERENCES continuityos.contracts (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES continuityos.memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES continuityos.memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, published_by) REFERENCES continuityos.memberships (tenant_id, user_id),
  CHECK ((document IS NULL) = (checksum IS NULL)),
  CHECK (
    (state = 'draft' AND published_by IS NULL AND published_at IS NULL AND effective_at IS NULL
      AND reviewer_note IS NULL)
    OR (state = 'published' AND document IS NOT NULL AND published_by IS NOT NULL
      AND published_at IS NOT NULL AND effective_at = published_at + interval '10 seconds')
  )
);
-- At most one draft per contract.
CREATE UNIQUE INDEX contract_versions_one_draft
  ON continuityos.contract_versions (tenant_id, contract_id) WHERE state = 'draft';
-- The version in force, and the evaluator's search for published versions of a contract.
CREATE INDEX contract_versions_published
  ON continuityos.contract_versions (tenant_id, contract_id, effective_at DESC)
  WHERE state = 'published';

-- A published version never changes or disappears. Publishing is a change of state and nothing else:
-- the text, document and checksum stay those the publisher reviewed (ADR-0013, section 5). The
-- publisher is the session's user, who must be an active owner or admin (ADR-0015). The times come
-- from the database's clock: effective 10 s after publication (ADR-0014, section 3). A publishing
-- transaction that is already 5 s old is refused, so that it commits before its version takes effect.
CREATE FUNCTION continuityos.contract_versions_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.state = 'published' THEN
    RAISE EXCEPTION 'a published contract version cannot change'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.contract_id <> OLD.contract_id
    OR NEW.version <> OLD.version OR NEW.created_by <> OLD.created_by
    OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'a contract version cannot move' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.state = 'published' THEN
    IF NEW.source IS DISTINCT FROM OLD.source OR NEW.document IS DISTINCT FROM OLD.document
      OR NEW.checksum IS DISTINCT FROM OLD.checksum OR NEW.revision <> OLD.revision
      OR NEW.change_summary IS DISTINCT FROM OLD.change_summary
      OR NEW.updated_by <> OLD.updated_by THEN
      RAISE EXCEPTION 'publishing cannot change what was reviewed'
        USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    NEW.published_by := continuityos.current_user_id();
    IF NOT EXISTS (
      SELECT FROM continuityos.memberships AS m
      WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.published_by
        AND m.status = 'active' AND m.role IN ('owner', 'admin')
    ) THEN
      RAISE EXCEPTION 'only an active owner or admin publishes' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF clock_timestamp() - now() > interval '5 seconds' THEN
      RAISE EXCEPTION 'a publishing transaction must take less than 5 s'
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    NEW.published_at := clock_timestamp();
    NEW.effective_at := NEW.published_at + interval '10 seconds';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER contract_versions_guard BEFORE UPDATE OR DELETE ON continuityos.contract_versions
  FOR EACH ROW EXECUTE FUNCTION continuityos.contract_versions_guard();

-- Row triggers do not fire on TRUNCATE, so tables whose rows must outlive every role refuse it too.
CREATE FUNCTION continuityos.refuse_truncate() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% is never emptied', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
END
$$;
CREATE TRIGGER contracts_no_truncate BEFORE TRUNCATE ON continuityos.contracts
  FOR EACH STATEMENT EXECUTE FUNCTION continuityos.refuse_truncate();
CREATE TRIGGER contract_versions_no_truncate BEFORE TRUNCATE ON continuityos.contract_versions
  FOR EACH STATEMENT EXECUTE FUNCTION continuityos.refuse_truncate();

------------------------------------------------------------------------------------------------------
-- Key secrets (ADR-0014, section 4)
------------------------------------------------------------------------------------------------------

-- One random secret per organization, for the keyed hashes of keys taken from event data. Only the
-- evaluator reads it. 32 bytes from two version 4 UUIDs, which PostgreSQL draws from a
-- cryptographically strong source: 244 random bits.
CREATE TABLE continuityos.contract_key_secrets (
  tenant_id uuid PRIMARY KEY REFERENCES continuityos.organizations (id),
  secret bytea NOT NULL
    DEFAULT (uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()))
    CHECK (octet_length(secret) = 32),
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Row-level security applies to the owner too, so it is lifted for the backfill, in this transaction.
ALTER TABLE continuityos.organizations NO FORCE ROW LEVEL SECURITY;
INSERT INTO continuityos.contract_key_secrets (tenant_id)
SELECT id FROM continuityos.organizations;
ALTER TABLE continuityos.organizations FORCE ROW LEVEL SECURITY;

-- Every new organization gets its secret in the same transaction. The trigger runs with the inserting
-- role's rights, which is the control API inside its new organization's context.
CREATE FUNCTION continuityos.create_contract_key_secret() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO continuityos.contract_key_secrets (tenant_id) VALUES (NEW.id);
  RETURN NULL;
END
$$;
CREATE TRIGGER create_contract_key_secret AFTER INSERT ON continuityos.organizations
  FOR EACH ROW EXECUTE FUNCTION continuityos.create_contract_key_secret();

------------------------------------------------------------------------------------------------------
-- Evaluation state (ADR-0014, sections 5 to 11). Only the evaluator writes it, and only for published
-- versions.
------------------------------------------------------------------------------------------------------

-- Refuses state and results for a version the session cannot see as published. The evaluator's policy
-- shows it published versions only, and foreign keys alone would not, because they ignore row-level
-- security.
CREATE FUNCTION continuityos.require_published_version() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM continuityos.contract_versions AS v
    WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.contract_version_id AND v.state = 'published'
  ) THEN
    RAISE EXCEPTION 'evaluation needs a published contract version'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END
$$;

-- One row per contract version, rule and keyed hash of a key. Every change for that key happens under
-- a lock on this row.
CREATE TABLE continuityos.contract_rule_keys (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  contract_version_id uuid NOT NULL,
  invariant_id text NOT NULL
    CHECK (invariant_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(invariant_id) <= 63),
  key_hash bytea NOT NULL CHECK (octet_length(key_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, contract_version_id, invariant_id, key_hash),
  UNIQUE (tenant_id, id),
  -- Target for instances, which must belong to the key's version and rule.
  UNIQUE (tenant_id, id, contract_version_id, invariant_id),
  FOREIGN KEY (tenant_id, contract_version_id)
    REFERENCES continuityos.contract_versions (tenant_id, id)
);

-- A rule's events for one key. Deleted with the event, if the event goes first.
CREATE TABLE continuityos.contract_rule_evidence (
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  key_id uuid NOT NULL,
  record_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('match', 'start', 'end')),
  event_time timestamptz NOT NULL,
  received_at timestamptz NOT NULL,
  clock_skew boolean NOT NULL,
  PRIMARY KEY (tenant_id, key_id, record_id),
  FOREIGN KEY (tenant_id, key_id) REFERENCES continuityos.contract_rule_keys (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, record_id) REFERENCES continuityos.event_inbox (tenant_id, id)
    ON DELETE CASCADE
);

-- Every result belongs to an instance: a key (count rules), a start event (sequence rules) or a
-- correlation (missing keys and not_applicable). Removing a key's row, or a start event, removes its
-- instances and their deadlines; results keep the instance's ID.
CREATE TABLE continuityos.contract_instances (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  contract_version_id uuid NOT NULL,
  invariant_id text NOT NULL
    CHECK (invariant_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(invariant_id) <= 63),
  kind text NOT NULL CHECK (kind IN ('key', 'start', 'correlation')),
  key_id uuid,
  start_record_id uuid,
  -- The envelope attribute, not event data.
  correlation_id text CHECK (char_length(correlation_id) BETWEEN 1 AND 128),
  -- A receipt time computed from receipt times only (ADR-0014, section 6). Null until known.
  cutoff timestamptz,
  -- The highest result sequence number recorded, 0 for none.
  latest_sequence integer NOT NULL DEFAULT 0 CHECK (latest_sequence >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, contract_version_id)
    REFERENCES continuityos.contract_versions (tenant_id, id),
  FOREIGN KEY (tenant_id, key_id, contract_version_id, invariant_id)
    REFERENCES continuityos.contract_rule_keys (tenant_id, id, contract_version_id, invariant_id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, start_record_id) REFERENCES continuityos.event_inbox (tenant_id, id)
    ON DELETE CASCADE,
  CHECK (
    (kind = 'key' AND key_id IS NOT NULL AND start_record_id IS NULL AND correlation_id IS NULL)
    OR (kind = 'start' AND key_id IS NOT NULL AND start_record_id IS NOT NULL
      AND correlation_id IS NULL)
    OR (kind = 'correlation' AND key_id IS NULL AND start_record_id IS NULL
      AND correlation_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX contract_instances_key ON continuityos.contract_instances (tenant_id, key_id)
  WHERE kind = 'key';
CREATE UNIQUE INDEX contract_instances_start
  ON continuityos.contract_instances (tenant_id, key_id, start_record_id) WHERE kind = 'start';
CREATE UNIQUE INDEX contract_instances_correlation
  ON continuityos.contract_instances (tenant_id, contract_version_id, invariant_id, correlation_id)
  WHERE kind = 'correlation';

-- One row per contract version and correlation (ADR-0014, sections 6 and 7). Its cutoff is the first
-- quiet gap in its receipt times, which first and last times alone cannot give, so the evaluator stores
-- it. Rules that started only through events without a key are listed apart, for MISSING_KEY.
CREATE TABLE continuityos.contract_correlations (
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  contract_version_id uuid NOT NULL,
  correlation_id text NOT NULL CHECK (char_length(correlation_id) BETWEEN 1 AND 128),
  first_received_at timestamptz NOT NULL,
  last_received_at timestamptz NOT NULL,
  cutoff timestamptz,
  started_invariants text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(started_invariants) <= 20 AND array_position(started_invariants, NULL) IS NULL),
  missing_key_invariants text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(missing_key_invariants) <= 20
      AND array_position(missing_key_invariants, NULL) IS NULL),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, contract_version_id, correlation_id),
  FOREIGN KEY (tenant_id, contract_version_id)
    REFERENCES continuityos.contract_versions (tenant_id, id),
  CHECK (first_received_at <= last_received_at)
);

-- The receipt time up to which every event of the organization has been processed or recorded as
-- dead-lettered by the evaluator (ADR-0014, section 8).
CREATE TABLE continuityos.contract_watermarks (
  tenant_id uuid PRIMARY KEY REFERENCES continuityos.organizations (id),
  through timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- How many keys, open instances and open correlations a version tracks, and how many it no longer
-- tracks because it reached its limit (ADR-0014, section 11). Changed under this row's lock, so two
-- evaluators cannot both pass the limit.
CREATE TABLE continuityos.contract_version_tracking (
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  contract_version_id uuid NOT NULL,
  tracked bigint NOT NULL DEFAULT 0 CHECK (tracked >= 0),
  untracked bigint NOT NULL DEFAULT 0 CHECK (untracked >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, contract_version_id),
  FOREIGN KEY (tenant_id, contract_version_id)
    REFERENCES continuityos.contract_versions (tenant_id, id)
);

-- One deadline per instance or correlation. IDs and times only: no key and no event data (ADR-0014,
-- section 10).
CREATE TABLE continuityos.contract_deadlines (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  kind text NOT NULL CHECK (kind IN ('instance', 'correlation')),
  instance_id uuid,
  contract_version_id uuid,
  correlation_id text CHECK (char_length(correlation_id) BETWEEN 1 AND 128),
  cutoff timestamptz NOT NULL,
  next_check_at timestamptz NOT NULL,
  claimed_until timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 1000),
  parked boolean NOT NULL DEFAULT false,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, instance_id) REFERENCES continuityos.contract_instances (tenant_id, id)
    ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, contract_version_id, correlation_id)
    REFERENCES continuityos.contract_correlations (tenant_id, contract_version_id, correlation_id)
    ON DELETE CASCADE,
  CHECK (
    (kind = 'instance' AND instance_id IS NOT NULL AND contract_version_id IS NULL
      AND correlation_id IS NULL)
    OR (kind = 'correlation' AND instance_id IS NULL AND contract_version_id IS NOT NULL
      AND correlation_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX contract_deadlines_instance ON continuityos.contract_deadlines (tenant_id, instance_id)
  WHERE kind = 'instance';
CREATE UNIQUE INDEX contract_deadlines_correlation
  ON continuityos.contract_deadlines (tenant_id, contract_version_id, correlation_id)
  WHERE kind = 'correlation';
CREATE INDEX contract_deadlines_claimable ON continuityos.contract_deadlines (next_check_at)
  WHERE NOT parked;

-- Across organizations the evaluator may only claim, count attempts, park and release: change the
-- claim time, the attempts and the parked flag. Inside an organization it may change the rest. A
-- column grant cannot tell the two apart, so this trigger does (ADR-0014, section 12).
CREATE FUNCTION continuityos.contract_deadlines_claim_only() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF continuityos.current_tenant_id() IS NULL AND (
    NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.instance_id IS DISTINCT FROM OLD.instance_id
    OR NEW.contract_version_id IS DISTINCT FROM OLD.contract_version_id
    OR NEW.correlation_id IS DISTINCT FROM OLD.correlation_id
    OR NEW.cutoff IS DISTINCT FROM OLD.cutoff OR NEW.next_check_at IS DISTINCT FROM OLD.next_check_at
  ) THEN
    RAISE EXCEPTION 'outside an organization, a deadline can only be claimed'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER contract_deadlines_claim_only BEFORE UPDATE ON continuityos.contract_deadlines
  FOR EACH ROW EXECUTE FUNCTION continuityos.contract_deadlines_claim_only();

-- Results (specification section 12.1). Insert-only, whatever the role (ADR-0014, section 9). They
-- outlive the evaluation state: the instance ID groups a result's history without a key to the
-- instance, and evidence refers to stored events by record ID, so a key is shown only while its event
-- exists. A correction supersedes a result of the same instance.
CREATE TABLE continuityos.invariant_evaluations (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL REFERENCES continuityos.organizations (id),
  contract_version_id uuid NOT NULL,
  invariant_id text NOT NULL
    CHECK (invariant_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(invariant_id) <= 63),
  instance_id uuid NOT NULL,
  sequence integer NOT NULL CHECK (sequence >= 1),
  result text NOT NULL CHECK (result IN ('pass', 'fail', 'indeterminate', 'not_applicable')),
  reason text CHECK (reason ~ '^[A-Z][A-Z_]{0,39}$'),
  -- The correlation of the first evidence, or of the instance.
  correlation_id text CHECK (char_length(correlation_id) BETWEEN 1 AND 128),
  evidence_refs uuid[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(evidence_refs) <= 20 AND array_position(evidence_refs, NULL) IS NULL),
  evidence_count integer NOT NULL DEFAULT 0 CHECK (evidence_count >= cardinality(evidence_refs)),
  supersedes uuid,
  evaluated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, instance_id, sequence),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, instance_id, id),
  FOREIGN KEY (tenant_id, contract_version_id)
    REFERENCES continuityos.contract_versions (tenant_id, id),
  FOREIGN KEY (tenant_id, instance_id, supersedes)
    REFERENCES continuityos.invariant_evaluations (tenant_id, instance_id, id),
  CHECK ((sequence = 1) = (supersedes IS NULL))
);
-- For counts and lists: by version, by outcome (specification section 12.3) and by correlation.
CREATE INDEX invariant_evaluations_version
  ON continuityos.invariant_evaluations (tenant_id, contract_version_id, evaluated_at DESC, id DESC);
CREATE INDEX invariant_evaluations_result
  ON continuityos.invariant_evaluations (tenant_id, result, evaluated_at DESC);
CREATE INDEX invariant_evaluations_correlation
  ON continuityos.invariant_evaluations (tenant_id, correlation_id, evaluated_at DESC)
  WHERE correlation_id IS NOT NULL;

CREATE FUNCTION continuityos.insert_only() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% rows are never changed or deleted', TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END
$$;
CREATE TRIGGER invariant_evaluations_insert_only BEFORE UPDATE OR DELETE
  ON continuityos.invariant_evaluations
  FOR EACH ROW EXECUTE FUNCTION continuityos.insert_only();
CREATE TRIGGER invariant_evaluations_no_truncate BEFORE TRUNCATE ON continuityos.invariant_evaluations
  FOR EACH STATEMENT EXECUTE FUNCTION continuityos.refuse_truncate();

CREATE TRIGGER contract_rule_keys_published BEFORE INSERT ON continuityos.contract_rule_keys
  FOR EACH ROW EXECUTE FUNCTION continuityos.require_published_version();
CREATE TRIGGER contract_instances_published BEFORE INSERT ON continuityos.contract_instances
  FOR EACH ROW EXECUTE FUNCTION continuityos.require_published_version();
CREATE TRIGGER contract_correlations_published BEFORE INSERT ON continuityos.contract_correlations
  FOR EACH ROW EXECUTE FUNCTION continuityos.require_published_version();
CREATE TRIGGER contract_version_tracking_published BEFORE INSERT
  ON continuityos.contract_version_tracking
  FOR EACH ROW EXECUTE FUNCTION continuityos.require_published_version();
CREATE TRIGGER invariant_evaluations_published BEFORE INSERT ON continuityos.invariant_evaluations
  FOR EACH ROW EXECUTE FUNCTION continuityos.require_published_version();

-- Messages the evaluator dead-lettered, recorded before the offset is committed and resolved when a
-- replayed event is processed (ADR-0014, section 1). Only messages that name an organization and a
-- record are recorded; their type and receipt time come from the message. There is no foreign key: a
-- message whose event or organization does not exist must still be recorded, or its partition would
-- stop. Such a row holds no watermark back, because the watermark walks stored events.
CREATE TABLE continuityos.evaluator_dead_letters (
  tenant_id uuid NOT NULL,
  record_id uuid NOT NULL,
  type text NOT NULL CHECK (type ~ '^[a-z0-9._-]{1,128}$' AND strpos(type, '.') > 0),
  received_at timestamptz NOT NULL,
  reason text NOT NULL CHECK (reason ~ '^[A-Z][A-Z_]{0,39}$'),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, record_id)
);
CREATE INDEX evaluator_dead_letters_received
  ON continuityos.evaluator_dead_letters (tenant_id, received_at);

-- The watermark advances over an organization's events in receipt order (ADR-0014, section 8).
CREATE INDEX event_inbox_received ON continuityos.event_inbox (tenant_id, received_at, id);

------------------------------------------------------------------------------------------------------
-- Each consumer's own records (ADR-0014, section 12)
------------------------------------------------------------------------------------------------------

-- The consumer name each runtime role writes under. Any other role, including a future one, gets
-- null, which matches no row.
CREATE FUNCTION continuityos.current_consumer() RETURNS text
  LANGUAGE sql STABLE
  RETURN CASE current_user
    WHEN 'continuityos_worker' THEN 'correlation-projector'
    WHEN 'continuityos_evaluator' THEN 'contract-evaluator'
  END;

-- Existing rows are the worker's.
ALTER TABLE continuityos.consumer_attempts
  ADD COLUMN consumer text NOT NULL DEFAULT 'correlation-projector'
    CHECK (consumer IN ('correlation-projector', 'contract-evaluator'));
ALTER TABLE continuityos.consumer_attempts ALTER COLUMN consumer DROP DEFAULT;
ALTER TABLE continuityos.consumer_attempts DROP CONSTRAINT consumer_attempts_pkey;
ALTER TABLE continuityos.consumer_attempts
  ADD PRIMARY KEY (consumer, consumer_group, topic, kafka_partition);

CREATE POLICY evaluator_only ON continuityos.consumer_attempts TO continuityos_evaluator
  USING (true) WITH CHECK (true);
-- Restrictive, and for every role: they only narrow what the other policies allow. Neither program can
-- skip, reset or fake the other's progress, and a role this function does not name gets nothing.
CREATE POLICY own_consumer ON continuityos.consumer_attempts AS RESTRICTIVE
  USING (consumer = continuityos.current_consumer())
  WITH CHECK (consumer = continuityos.current_consumer());
CREATE POLICY own_consumer ON continuityos.processed_events AS RESTRICTIVE
  USING (consumer = continuityos.current_consumer())
  WITH CHECK (consumer = continuityos.current_consumer());

------------------------------------------------------------------------------------------------------
-- Row-level security
------------------------------------------------------------------------------------------------------

ALTER TABLE continuityos.contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contracts FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_key_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_key_secrets FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_rule_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_rule_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_rule_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_rule_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_instances FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_correlations ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_correlations FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_watermarks ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_watermarks FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_version_tracking ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_version_tracking FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_deadlines ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.contract_deadlines FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.invariant_evaluations ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.invariant_evaluations FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.evaluator_dead_letters ENABLE ROW LEVEL SECURITY;
ALTER TABLE continuityos.evaluator_dead_letters FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON continuityos.contracts
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.contract_key_secrets
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.contract_rule_keys
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.contract_rule_evidence
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.contract_instances
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.contract_correlations
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.contract_watermarks
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.contract_version_tracking
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.contract_deadlines
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.invariant_evaluations
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY tenant_isolation ON continuityos.evaluator_dead_letters
  USING (tenant_id = continuityos.current_tenant_id());

-- The control API sees every version of its organization; the evaluator sees published ones only.
CREATE POLICY tenant_isolation ON continuityos.contract_versions TO continuityos_app
  USING (tenant_id = continuityos.current_tenant_id());
CREATE POLICY evaluator_reads_published ON continuityos.contract_versions FOR SELECT
  TO continuityos_evaluator
  USING (tenant_id = continuityos.current_tenant_id() AND state = 'published');

-- The second cross-organization exception (ADR-0014, section 12): the deadline sweep finds and claims
-- due rows of every organization. Only while no organization is set, so it never mixes with the
-- organization's own policy, and only to select and update. The trigger above limits what an update
-- outside an organization may change.
CREATE POLICY evaluator_finds_deadlines ON continuityos.contract_deadlines FOR SELECT
  TO continuityos_evaluator
  USING (continuityos.current_tenant_id() IS NULL);
CREATE POLICY evaluator_claims_deadlines ON continuityos.contract_deadlines FOR UPDATE
  TO continuityos_evaluator
  USING (continuityos.current_tenant_id() IS NULL)
  WITH CHECK (continuityos.current_tenant_id() IS NULL);

------------------------------------------------------------------------------------------------------
-- Grants
------------------------------------------------------------------------------------------------------

-- Control API: contracts, drafts and publishing (task 04), results (task 07), and creating each new
-- organization's key secret through the trigger, which it can never read. Publishing sets the state
-- and the reviewer's note; the trigger sets the publisher and the times.
GRANT SELECT, INSERT (tenant_id, project_id, system_id, environment_id, name, process, created_by)
  ON continuityos.contracts TO continuityos_app;
GRANT SELECT,
  INSERT (tenant_id, contract_id, version, source, document, checksum, change_summary, created_by,
    updated_by),
  UPDATE (state, revision, source, document, checksum, change_summary, updated_by, updated_at,
    reviewer_note)
  ON continuityos.contract_versions TO continuityos_app;
GRANT INSERT (tenant_id) ON continuityos.contract_key_secrets TO continuityos_app;
GRANT SELECT ON continuityos.invariant_evaluations, continuityos.contract_version_tracking
  TO continuityos_app;

-- Contract evaluator. Deadline columns are listed, so that a column added later is not readable across
-- organizations without review.
GRANT SELECT ON continuityos.event_inbox TO continuityos_evaluator;
GRANT SELECT (id, tenant_id, project_id, system_id, environment_id, name, process)
  ON continuityos.contracts TO continuityos_evaluator;
GRANT SELECT (id, tenant_id, contract_id, version, state, document, checksum, effective_at)
  ON continuityos.contract_versions TO continuityos_evaluator;
GRANT SELECT ON continuityos.contract_key_secrets TO continuityos_evaluator;
GRANT SELECT, INSERT, DELETE ON continuityos.contract_rule_keys TO continuityos_evaluator;
GRANT SELECT, INSERT, DELETE ON continuityos.contract_rule_evidence TO continuityos_evaluator;
GRANT SELECT, INSERT, DELETE, UPDATE (cutoff, latest_sequence, updated_at)
  ON continuityos.contract_instances TO continuityos_evaluator;
GRANT SELECT, INSERT, DELETE,
    UPDATE (first_received_at, last_received_at, cutoff, started_invariants, missing_key_invariants,
      updated_at)
  ON continuityos.contract_correlations TO continuityos_evaluator;
GRANT SELECT, INSERT, UPDATE (through, updated_at)
  ON continuityos.contract_watermarks TO continuityos_evaluator;
GRANT SELECT, INSERT, UPDATE (tracked, untracked, updated_at)
  ON continuityos.contract_version_tracking TO continuityos_evaluator;
GRANT SELECT (id, tenant_id, kind, instance_id, contract_version_id, correlation_id, cutoff,
    next_check_at, claimed_until, attempts, parked),
  INSERT, DELETE, UPDATE (cutoff, next_check_at, claimed_until, attempts, parked)
  ON continuityos.contract_deadlines TO continuityos_evaluator;
GRANT SELECT, INSERT ON continuityos.invariant_evaluations TO continuityos_evaluator;
GRANT SELECT, INSERT, DELETE ON continuityos.evaluator_dead_letters TO continuityos_evaluator;
GRANT SELECT, INSERT ON continuityos.processed_events TO continuityos_evaluator;
GRANT SELECT, INSERT, UPDATE (committed_offset, attempts, updated_at)
  ON continuityos.consumer_attempts TO continuityos_evaluator;

-- Down Migration

-- This deletes every contract, version and result. The evaluator's processing records go too, so that
-- a later up evaluates those events again instead of skipping them.
REVOKE ALL ON continuityos.consumer_attempts, continuityos.processed_events,
    continuityos.event_inbox
  FROM continuityos_evaluator;
DROP POLICY own_consumer ON continuityos.processed_events;
DROP POLICY own_consumer ON continuityos.consumer_attempts;
DROP POLICY evaluator_only ON continuityos.consumer_attempts;
ALTER TABLE continuityos.processed_events NO FORCE ROW LEVEL SECURITY;
DELETE FROM continuityos.processed_events WHERE consumer = 'contract-evaluator';
ALTER TABLE continuityos.processed_events FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.consumer_attempts NO FORCE ROW LEVEL SECURITY;
DELETE FROM continuityos.consumer_attempts WHERE consumer <> 'correlation-projector';
ALTER TABLE continuityos.consumer_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE continuityos.consumer_attempts DROP CONSTRAINT consumer_attempts_pkey;
ALTER TABLE continuityos.consumer_attempts ADD PRIMARY KEY (consumer_group, topic, kafka_partition);
ALTER TABLE continuityos.consumer_attempts DROP COLUMN consumer;
DROP FUNCTION continuityos.current_consumer();
DROP INDEX continuityos.event_inbox_received;
DROP TABLE continuityos.evaluator_dead_letters, continuityos.invariant_evaluations,
  continuityos.contract_deadlines, continuityos.contract_version_tracking,
  continuityos.contract_watermarks, continuityos.contract_correlations,
  continuityos.contract_instances, continuityos.contract_rule_evidence,
  continuityos.contract_rule_keys;
DROP FUNCTION continuityos.insert_only(), continuityos.contract_deadlines_claim_only(),
  continuityos.require_published_version();
DROP TRIGGER create_contract_key_secret ON continuityos.organizations;
DROP FUNCTION continuityos.create_contract_key_secret();
DROP TABLE continuityos.contract_key_secrets, continuityos.contract_versions,
  continuityos.contracts;
DROP FUNCTION continuityos.contract_versions_guard(), continuityos.refuse_truncate(),
  continuityos.contracts_target_kind();
