SET search_path = timetable, pg_catalog;

DO $$
BEGIN
  IF (SELECT count(*) FROM pg_tables WHERE schemaname = 'timetable') <> 25
    OR EXISTS (SELECT FROM pg_constraint WHERE connamespace = 'timetable'::regnamespace
    AND contype IN ('f', 'c', 'x') AND NOT convalidated)
  THEN
    RAISE EXCEPTION 'SCHEMA_INCOMPLETE';
  END IF;

  IF has_schema_privilege('timetable_api', 'timetable', 'CREATE')
    OR has_schema_privilege('timetable_worker', 'timetable', 'CREATE')
    OR has_table_privilege('timetable_api', 'public.schema_history', 'UPDATE')
    OR has_table_privilege('timetable_worker', 'timetable.user_account', 'SELECT')
    OR has_column_privilege('timetable_worker', 'timetable.teacher_block', 'reason', 'SELECT')
    OR has_column_privilege('timetable_api', 'timetable.schedule', 'status', 'UPDATE')
    OR has_function_privilege(
      'timetable_worker',
      'timetable.publish_batch(bigint,text,bigint[],bigint[])',
      'EXECUTE'
    )
    OR has_function_privilege(
      'timetable_worker',
      'timetable.publish_reviewed(bigint,text,bigint[],bigint[],jsonb,text)',
      'EXECUTE'
    )
    OR NOT has_function_privilege(
      'timetable_api',
      'timetable.publish_reviewed(bigint,text,bigint[],bigint[],jsonb,text)',
      'EXECUTE'
    )
    OR has_function_privilege(
      'timetable_api',
      'timetable.materialize_lessons(bigint,integer,date)',
      'EXECUTE'
    )
  THEN
    RAISE EXCEPTION 'EXCESSIVE_PRIVILEGES';
  END IF;

  IF NOT has_column_privilege('timetable_worker', 'timetable.teacher_block', 'block_date', 'SELECT')
    OR NOT has_sequence_privilege('timetable_api', 'timetable.generation_job_job_id_seq', 'USAGE')
  THEN
    RAISE EXCEPTION 'MISSING_PRIVILEGES';
  END IF;
END $$;

SELECT 'schema: 25 application tables; validated foreign keys/checks/exclusions; role boundaries OK';
