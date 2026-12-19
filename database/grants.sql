SET LOCAL search_path = timetable, pg_catalog;
REVOKE ALL ON SCHEMA timetable FROM PUBLIC;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA timetable FROM PUBLIC;

GRANT USAGE ON SCHEMA timetable TO timetable_api, timetable_worker;
GRANT SELECT ON ALL TABLES IN SCHEMA timetable TO timetable_api;
GRANT INSERT, UPDATE, DELETE ON person, student, teacher, administrator, user_account, user_session,
    academic_group, building, room, discipline, teacher_discipline, time_slot, academic_term,
    study_load, teacher_block, schedule_entry, schedule_change TO timetable_api;
GRANT INSERT(group_id, term_id, author_id, source_id), DELETE ON schedule TO timetable_api;
GRANT INSERT(author_id, parameters, input_revision), UPDATE(cancel_requested) ON generation_job
  TO timetable_api;
GRANT EXECUTE ON FUNCTION publish_batch(bigint, text, bigint[], bigint[]) TO timetable_api;
GRANT SELECT ON academic_group, student, teacher, teacher_discipline, teacher_block, discipline,
    study_load, academic_term, time_slot, building, room, schedule, schedule_entry, expanded_entry,
    lesson_occurrence, lesson_reservation, actual_lesson, lesson_teacher, group_tree, group_size, calendar_revision,
    generation_job TO timetable_worker;

REVOKE SELECT ON teacher_block FROM timetable_worker;
GRANT SELECT (teacher_id, block_date, slot_id) ON teacher_block TO timetable_worker;
GRANT INSERT(group_id, term_id, author_id, source_id) ON schedule TO timetable_worker;
GRANT INSERT ON schedule_entry TO timetable_worker;
GRANT EXECUTE ON FUNCTION claim_job(uuid) TO timetable_worker;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA timetable TO timetable_api;

GRANT USAGE, SELECT ON SEQUENCE schedule_schedule_id_seq TO timetable_worker;
GRANT EXECUTE ON FUNCTION
  occurs_on(date, date, date, smallint, week_type)
  TO timetable_api, timetable_worker;
GRANT EXECUTE ON FUNCTION
  finish_job(bigint, uuid, text, jsonb), heartbeat_job(bigint, uuid, integer)
  TO timetable_worker;
