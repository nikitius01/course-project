SET search_path = timetable, pg_catalog;

CREATE FUNCTION public.test_assert(ok boolean, reason text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION '%', reason;
  END IF;
END $$;

SELECT public.test_assert(
  (SELECT count(*) = 42 FROM student)
    AND (SELECT students = 30 FROM group_size WHERE group_id = 1)
    AND (SELECT sum(pair_count) = 30 FROM study_load) AND NOT EXISTS (SELECT FROM actual_lesson), 'B: seed');
SELECT public.test_assert(NOT has_table_privilege('timetable_worker', 'timetable.user_account', 'SELECT')
    AND NOT has_schema_privilege('timetable_api', 'timetable', 'CREATE')
    AND NOT has_function_privilege('timetable_worker', 'timetable.publish_batch(bigint,text,bigint[],bigint[])', 'EXECUTE'),
  'B: privileges');

BEGIN;

INSERT INTO user_session(token_hash, account_id, expires_at)
SELECT decode(repeat('00', 32), 'hex'), account_id, now() + interval '1 hour'
  FROM user_account WHERE role = 'TEACHER';
UPDATE user_account SET is_active = false WHERE role = 'TEACHER';
SELECT public.test_assert((SELECT revoked_at IS NOT NULL FROM user_session), 'B: session revocation');

ROLLBACK;

SET ROLE timetable_api;

INSERT INTO schedule(group_id, term_id, author_id)
SELECT group_id, 1, (SELECT account_id FROM user_account WHERE role = 'DISPATCHER')
FROM academic_group
ORDER BY group_id;

-- Группа Г занимается в девять нечётных понедельников и один чётный. Подгруппы работают одновременно.
INSERT INTO schedule_entry(schedule_id, entry_no, day_of_week, week_type, slot_id, discipline_id,
  teacher_id, room_id, lesson_type, load_id, single_date, pinned) VALUES
  (1, 1, 1, 'ODD', 1, 1, 1, 2, 'LECTURE', 1, NULL, true),
  (1, 2, NULL, NULL, 1, 1, 1, 2, 'LECTURE', 1, '2026-09-07', false),
  (2, 1, 2, 'EVEN', 2, 1, 1, 3, 'LAB', 2, NULL, false),
  (3, 1, 2, 'EVEN', 2, 1, 2, 4, 'LAB', 3, NULL, false);

INSERT INTO schedule_entry(schedule_id, entry_no, day_of_week, week_type, slot_id, discipline_id,
  teacher_id, room_id, lesson_type, load_id, single_date)
SELECT 4, i, NULL, NULL, 1, 2, 3, 1, 'PRACTICE', 4, date '2026-09-02'+7*(i-1)
  FROM generate_series(1, 4) i;

CREATE TEMP VIEW test_versions AS SELECT array_agg(revision ORDER BY schedule_id) AS rev FROM schedule;

DO $$
DECLARE
  actor bigint;
  ids bigint[] := ARRAY[1, 2, 3, 4];
  revs bigint[];
  answer jsonb;
BEGIN
  SELECT account_id INTO STRICT actor FROM user_account WHERE role = 'DISPATCHER';
  SELECT rev INTO revs FROM test_versions;
  BEGIN
    PERFORM publish_batch(actor, 'bad', ids, ARRAY[0, 0, 0, 0]::bigint[]);
    RAISE EXCEPTION 'B: missed stale version';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM <> 'STALE_OR_INVALID_DRAFT' THEN
        RAISE;
      END IF;
  END;

  BEGIN
    UPDATE schedule_entry SET room_id = 1 WHERE schedule_id = 1;
    PERFORM publish_batch(actor, 'capacity', ids, (SELECT rev FROM test_versions));
    RAISE EXCEPTION 'B: missed capacity';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM <> 'ROOM_CAPACITY_OR_EMPTY_GROUP' THEN
        RAISE;
      END IF;
  END;

  BEGIN
    UPDATE schedule_entry SET room_id = 4 WHERE schedule_id = 2;
    PERFORM publish_batch(actor, 'room', ids, (SELECT rev FROM test_versions));
    RAISE EXCEPTION 'B: missed room overlap';
  EXCEPTION
    WHEN unique_violation THEN
      NULL;
  END;

  BEGIN
    UPDATE schedule_entry SET single_date = '2026-09-08', slot_id = 2 WHERE schedule_id = 1 AND entry_no = 2;
    PERFORM publish_batch(actor, 'subgroups', ids, (SELECT rev FROM test_versions));
    RAISE EXCEPTION 'B: missed group overlap';
  EXCEPTION
    WHEN unique_violation THEN
      NULL;
  END;

  BEGIN
    DELETE FROM schedule_entry WHERE schedule_id = 1 AND entry_no = 2;
    PERFORM publish_batch(actor, 'partial', ids, (SELECT rev FROM test_versions));
    RAISE EXCEPTION 'B: missed incomplete plan';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM <> 'PLAN_MISMATCH' THEN
        RAISE;
      END IF;
  END;
  PERFORM public.test_assert(NOT EXISTS (SELECT FROM actual_lesson), 'B: failed rollback');
  answer := publish_batch(actor, 'release', ids, revs);
  PERFORM public.test_assert(answer = publish_batch(actor, 'release', ids, revs), 'B: idempotency');
END $$;

RESET ROLE;
SELECT public.test_assert((SELECT count(*) = 30 FROM actual_lesson)
    AND (SELECT count(*) = 110 FROM lesson_reservation)
    AND (SELECT count(*) = 4 FROM audit_event WHERE action = 'PUBLISH'), 'B: publication');

INSERT INTO generation_job(author_id, parameters, input_revision)
SELECT account_id, '{}'::jsonb, (SELECT revision
  FROM calendar_revision) FROM user_account WHERE role = 'DISPATCHER';

SET ROLE timetable_worker;
SELECT public.test_assert((SELECT count(*) = 1
  FROM claim_job('00000000-0000-0000-0000-000000000001')), 'B: lease');
SELECT public.test_assert((SELECT count(*) = 0
  FROM claim_job('00000000-0000-0000-0000-000000000002')), 'B: double lease');
SELECT finish_job(1, '00000000-0000-0000-0000-000000000001', 'COMPLETED', '{}');

RESET ROLE;
