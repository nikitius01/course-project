SET search_path = timetable, pg_catalog;

DO $$
BEGIN
  IF (SELECT count(*) FROM schedule_load_snapshot) <> 288
    OR (SELECT sum(planned) FROM load_balance) <> 2448
    OR (SELECT count(*) FROM lesson_occurrence) <> 2448
    OR (SELECT count(*) FROM actual_lesson) <> 2447
    OR (SELECT count(*) FROM lesson_reservation) <> 7341
    OR (SELECT sum(missing) FROM load_balance) <> 1
    OR NOT EXISTS (SELECT
      FROM actual_lesson WHERE schedule_id = 1 AND entry_no = 3 AND lesson_date = '2026-09-01' AND slot_id = 5)
  THEN
    RAISE EXCEPTION 'A: import mismatch';
  END IF;
END $$;

BEGIN;
SELECT set_config('app.actor_id', (SELECT account_id::text
  FROM user_account WHERE role = 'DISPATCHER'), true);

DO $$
DECLARE
  oid_before bigint;
BEGIN
  SELECT occurrence_id INTO STRICT oid_before FROM lesson_occurrence
  WHERE schedule_id = 1 AND entry_no = 2 AND original_date = '2026-09-07';
  DELETE FROM schedule_change WHERE schedule_id = 1 AND entry_no = 2;
  IF (SELECT count(*) FROM actual_lesson) <> 2448 OR NOT EXISTS (
    SELECT FROM actual_lesson WHERE occurrence_id = oid_before)
  THEN
    RAISE EXCEPTION 'A: restore failed';
  END IF;
  BEGIN
    UPDATE schedule_change SET new_teacher_id = 19, new_date = '2026-09-02'
      WHERE schedule_id = 1 AND entry_no = 3;
    RAISE EXCEPTION 'A: missed block';
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM <> 'TEACHER_UNAVAILABLE' THEN
        RAISE;
      END IF;
  END;
  IF (SELECT count(*) FROM audit_event WHERE action = 'CHANGE_DELETE') <> 1
  THEN
    RAISE EXCEPTION 'A: missing audit';
  END IF;
END $$;

ROLLBACK;

ANALYZE lesson_reservation;

EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM lesson_reservation WHERE resource_kind = 'teacher'
    AND resource_id = 19 AND lesson_date BETWEEN '2026-08-31' AND '2026-09-05';
