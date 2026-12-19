SET search_path = timetable, pg_catalog;

BEGIN;

CREATE FUNCTION public.test_expect(statement text, expected_state text, expected_message text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE statement;
  EXCEPTION
    WHEN OTHERS THEN
      IF SQLSTATE = expected_state
        AND (expected_message IS NULL OR SQLERRM = expected_message) THEN
        RETURN;
      END IF;
      RAISE;
  END;
  RAISE EXCEPTION 'Unexpected success: %', statement;
END $$;

SET LOCAL ROLE timetable_api;

SELECT public.test_expect(
  $s$UPDATE user_account SET is_active = false WHERE role = 'ADMIN'$s$,
  'P0001', 'LAST_ADMIN_REQUIRED');

SELECT public.test_expect(
  $s$UPDATE user_account SET role = 'DISPATCHER' WHERE role = 'ADMIN'$s$,
  'P0001', 'LAST_ADMIN_REQUIRED');

SELECT public.test_expect($s$DELETE FROM user_account WHERE role = 'ADMIN'$s$,
  'P0001', 'LAST_ADMIN_REQUIRED');

SELECT public.test_expect(
  'DELETE FROM administrator', 'P0001', 'ACCOUNT_PROFILE_REQUIRED');

SELECT public.test_expect(
  $s$DELETE
  FROM student WHERE person_id = (SELECT person_id FROM user_account WHERE role = 'STUDENT')$s$,
  'P0001', 'ACCOUNT_PROFILE_REQUIRED');

SELECT public.test_expect(
  $s$DELETE
  FROM teacher WHERE person_id = (SELECT person_id FROM user_account WHERE role = 'TEACHER')$s$,
  'P0001', 'ACCOUNT_PROFILE_REQUIRED');

SELECT public.test_expect(
  $s$UPDATE administrator SET person_id = (SELECT person_id
  FROM user_account WHERE role = 'DISPATCHER')$s$,
  'P0001', 'ACCOUNT_PROFILE_REQUIRED');

SELECT public.test_expect(
  'UPDATE academic_group SET parent_group_id=2 WHERE group_id=1',
  'P0001', 'Cycle in the academic group hierarchy');

SELECT public.test_expect(
  $s$INSERT INTO room(building_id, number, capacity, room_type)
  VALUES (1, '101', 20, 'GENERAL')$s$, '23505');

INSERT INTO room(building_id, number, capacity, room_type) VALUES (2, '101', 20, 'GENERAL');

SELECT public.test_expect(
  $s$INSERT INTO time_slot VALUES (99, 99, '08:30', '09:00')$s$, '23P01');

SELECT public.test_expect(
  $s$INSERT INTO academic_term(academic_year, semester, starts_on, ends_on)
  VALUES ('2027/2028', 1, '2026-09-07', '2026-10-10')$s$, '23P01');

SELECT public.test_expect(
  $s$INSERT INTO study_load(group_id, term_id, discipline_id, lesson_type, pair_count)
  VALUES (1, 9999, 1, 'SEMINAR', 1)$s$, '23503');

SELECT public.test_expect(
  $s$INSERT INTO study_load(group_id, term_id, discipline_id, lesson_type, pair_count)
  VALUES (1, 1, 1, 'LECTURE', 10)$s$, '23505');

SELECT public.test_expect(
  'UPDATE study_load SET pair_count=0 WHERE load_id=1', '23514');

SELECT public.test_expect('DELETE FROM room WHERE room_id=2', '23503');

SELECT public.test_expect(
  'DELETE
  FROM teacher_discipline WHERE teacher_id=1 AND discipline_id=1', '23503');

SELECT public.test_expect(
  'UPDATE room SET capacity=24
  WHERE room_id=2', 'P0001', 'ROOM_CAPACITY_OR_EMPTY_GROUP');

SELECT public.test_expect(
  $s$UPDATE room SET room_type = 'GENERAL'
  WHERE room_id = 3$s$, 'P0001', 'LOAD_OR_ROOM_TYPE');

SELECT public.test_expect($s$INSERT INTO teacher_block(teacher_id, slot_id, block_date)
  VALUES (1, 1, '2026-08-31')$s$, 'P0001', 'TEACHER_UNAVAILABLE');

SELECT public.test_expect(
  $s$UPDATE academic_term SET ends_on = '2026-12-25'
  WHERE term_id = 1$s$, 'P0001', 'TERM_IN_USE');

SELECT public.test_expect(
  $s$UPDATE time_slot SET end_time = '09:30'
  WHERE slot_id = 1$s$, 'P0001', 'SLOT_IN_USE');

SELECT public.test_expect(
  'UPDATE schedule_entry SET pinned=false WHERE schedule_id=1 AND entry_no=1',
  'P0001', 'Published or archived entries cannot be edited');

-- Вставка проверяет доступ к последовательности на практике.
INSERT INTO generation_job(author_id, parameters, input_revision)
SELECT account_id, '{}'::jsonb, (SELECT revision
  FROM calendar_revision) FROM user_account WHERE role = 'DISPATCHER';

INSERT INTO user_session(token_hash, account_id, expires_at)
SELECT decode(repeat('11', 32), 'hex'), account_id, now() + interval '1 hour'
  FROM user_account WHERE role = 'STUDENT';
UPDATE user_account SET is_active = false WHERE role = 'STUDENT';
SELECT public.test_assert((SELECT revoked_at IS NOT NULL
  FROM user_session WHERE token_hash = decode(repeat('11', 32), 'hex')),
  'Session must be revoked');
DELETE FROM student WHERE person_id = (SELECT person_id FROM user_account WHERE role = 'STUDENT');

SELECT public.test_expect(
  $s$UPDATE user_account SET is_active = true WHERE role = 'STUDENT'$s$,
  'P0001', 'ACCOUNT_PROFILE_REQUIRED');

ROLLBACK;
SELECT 'integrity: last admin, active profiles, foreign keys, uniqueness, exclusions, calendar guards, sessions and API job creation OK';
