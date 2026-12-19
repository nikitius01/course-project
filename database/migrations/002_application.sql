SET LOCAL search_path = timetable, pg_catalog;
-- Remove the old statement validator before changing the template representation.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['academic_term','schedule','schedule_entry','schedule_change',
                            'teacher_discipline','teacher_block'] LOOP
    EXECUTE format('DROP TRIGGER calendar_check ON %I',t);
  END LOOP;
END $$;
DROP FUNCTION validate_calendar();
DROP PROCEDURE publish_schedule(bigint);
DROP VIEW actual_lesson;
ALTER TABLE user_account ADD COLUMN must_change_password boolean NOT NULL DEFAULT true;
CREATE TABLE user_session (
  token_hash bytea PRIMARY KEY CHECK(octet_length(token_hash)=32),
  account_id bigint NOT NULL REFERENCES user_account ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL CHECK(expires_at>created_at),
  revoked_at timestamptz
);
CREATE INDEX session_account ON user_session(account_id) WHERE revoked_at IS NULL;
CREATE INDEX session_expiry ON user_session(expires_at);
CREATE FUNCTION protect_account() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,timetable AS $$
BEGIN
  IF NEW.is_active AND (CASE NEW.role
    WHEN 'TEACHER' THEN NOT EXISTS(SELECT FROM teacher WHERE person_id=NEW.person_id)
    WHEN 'STUDENT' THEN NOT EXISTS(SELECT FROM student WHERE person_id=NEW.person_id)
    WHEN 'ADMIN' THEN NOT EXISTS(SELECT FROM administrator WHERE person_id=NEW.person_id)
    ELSE false END) THEN
    RAISE EXCEPTION 'ACCOUNT_PROFILE_REQUIRED';
  END IF;
  IF TG_OP='UPDATE' AND (OLD.role,OLD.password_hash,OLD.is_active,OLD.person_id)
    IS DISTINCT FROM (NEW.role,NEW.password_hash,NEW.is_active,NEW.person_id) THEN
    UPDATE user_session SET revoked_at=now() WHERE account_id=OLD.account_id AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER account_check BEFORE INSERT OR UPDATE ON user_account
FOR EACH ROW EXECUTE FUNCTION protect_account();

ALTER TABLE schedule
  ADD COLUMN author_id bigint REFERENCES user_account,
  ADD COLUMN source_id bigint REFERENCES schedule,
  ADD COLUMN revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN published_by bigint REFERENCES user_account,
  ADD CHECK(source_id IS DISTINCT FROM schedule_id);
ALTER TABLE schedule_entry
  ALTER COLUMN day_of_week DROP NOT NULL,
  ALTER COLUMN week_type DROP NOT NULL,
  ADD COLUMN single_date date,
  ADD COLUMN pinned boolean NOT NULL DEFAULT false,
  ADD COLUMN load_id bigint REFERENCES study_load,
  ADD CHECK ((single_date IS NULL AND day_of_week IS NOT NULL AND week_type IS NOT NULL)
          OR (single_date IS NOT NULL AND day_of_week IS NULL AND week_type IS NULL
              AND extract(isodow FROM single_date)<>7));
-- Existing published rows are immutable after the transactional backfill.
ALTER TABLE schedule_entry DISABLE TRIGGER draft_entry_row;
UPDATE schedule_entry e SET load_id=l.load_id
FROM schedule s JOIN study_load l USING(group_id,term_id)
WHERE s.schedule_id=e.schedule_id AND (e.discipline_id,e.lesson_type)=(l.discipline_id,l.lesson_type);
ALTER TABLE schedule_entry ENABLE TRIGGER draft_entry_row;
ALTER TABLE schedule_entry ALTER COLUMN load_id SET NOT NULL;
CREATE INDEX entry_load ON schedule_entry(load_id);
CREATE TABLE schedule_load_snapshot (
  schedule_id bigint REFERENCES schedule,
  load_id bigint REFERENCES study_load,
  discipline_id bigint NOT NULL REFERENCES discipline,
  lesson_type lesson_type NOT NULL,
  pair_count integer NOT NULL CHECK(pair_count>0),
  required_room_type room_type,
  PRIMARY KEY(schedule_id,load_id),
  UNIQUE(schedule_id,discipline_id,lesson_type)
);
CREATE TABLE audit_event (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  happened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id bigint REFERENCES user_account,
  action text NOT NULL,
  group_id bigint REFERENCES academic_group,
  schedule_id bigint REFERENCES schedule ON DELETE SET NULL,
  before_data jsonb, after_data jsonb
);
CREATE INDEX audit_group_time ON audit_event(group_id,happened_at DESC);
CREATE TABLE operation_request (
  account_id bigint REFERENCES user_account, operation text, request_key text,
  fingerprint text NOT NULL, result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(account_id,operation,request_key)
);
CREATE TABLE generation_job (
  job_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  author_id bigint NOT NULL REFERENCES user_account,
  parameters jsonb NOT NULL, input_revision bigint NOT NULL,
  status text NOT NULL DEFAULT 'QUEUED' CHECK(status IN
    ('QUEUED','RUNNING','COMPLETED','PARTIAL','TIMED_OUT','CANCELLED','FAILED')),
  progress integer NOT NULL DEFAULT 0 CHECK(progress BETWEEN 0 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(), lease_id uuid, lease_until timestamptz,
  cancel_requested boolean NOT NULL DEFAULT false, stale boolean NOT NULL DEFAULT false,
  result jsonb,
  CHECK ((status='RUNNING' AND lease_id IS NOT NULL AND lease_until IS NOT NULL)
      OR (status<>'RUNNING' AND lease_id IS NULL AND lease_until IS NULL))
);
CREATE INDEX job_queue ON generation_job(status,lease_until,job_id) WHERE status IN ('QUEUED','RUNNING');
CREATE TABLE calendar_revision (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  revision bigint NOT NULL DEFAULT 1
);
INSERT INTO calendar_revision DEFAULT VALUES;
