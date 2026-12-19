SET LOCAL search_path = timetable, pg_catalog;

-- В открытом расписании нет размеров аудиторий и утверждённых часов дисциплин.
ALTER TABLE discipline ALTER COLUMN hours DROP NOT NULL;
ALTER TABLE room ALTER COLUMN capacity DROP NOT NULL;
ALTER TABLE room ALTER COLUMN room_type DROP NOT NULL;

ALTER TYPE lesson_type ADD VALUE 'DEFENSE';
ALTER TYPE lesson_type ADD VALUE 'INFO';
ALTER TYPE lesson_type ADD VALUE 'EXTRA';

-- Преподаватель в основной записи ведёт пару или указан первым в комиссии.
-- В снимке храним идентификаторы всех членов комиссии в порядке отображения.
CREATE VIEW lesson_teacher AS
SELECT a.schedule_id, a.entry_no, a.group_id, a.term_id, a.original_date, a.lesson_date,
       a.slot_id, t.id::bigint AS teacher_id, a.discipline_id, a.room_id, a.lesson_type,
       a.occurrence_id, o.display_data->>'eventKey' AS event_key
FROM actual_lesson a
JOIN lesson_occurrence o USING (occurrence_id)
CROSS JOIN LATERAL jsonb_array_elements_text(
  coalesce(o.display_data->'teacherIds', jsonb_build_array(a.teacher_id))
) AS t(id);

CREATE VIEW teacher_lesson AS
SELECT a.teacher_id, lesson_date, slot_id, discipline_id, lesson_type,
       min(group_id) AS group_id, string_agg(o.display_data->>'group', ', '
         ORDER BY o.display_data->>'group') AS groups
FROM lesson_teacher a
JOIN lesson_occurrence o USING (occurrence_id, lesson_date, slot_id, discipline_id, lesson_type)
GROUP BY a.teacher_id, lesson_date, slot_id, discipline_id, lesson_type,
         coalesce(a.event_key, a.occurrence_id::text);

CREATE OR REPLACE FUNCTION validate_resources() RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, timetable AS $$
BEGIN
  IF EXISTS (
    SELECT FROM actual_lesson a JOIN academic_term t USING (term_id)
    WHERE a.lesson_date NOT BETWEEN t.starts_on AND t.ends_on OR extract(isodow FROM a.lesson_date) = 7
  ) THEN
    RAISE EXCEPTION 'OUTSIDE_CALENDAR';
  END IF;

  IF EXISTS (
    SELECT FROM lesson_teacher a LEFT JOIN teacher_discipline td USING (teacher_id, discipline_id)
    WHERE td.teacher_id IS NULL
  ) THEN
    RAISE EXCEPTION 'NO_TEACHER_PERMISSION';
  END IF;

  IF EXISTS (
    SELECT FROM lesson_teacher JOIN teacher_block USING (teacher_id, slot_id)
    WHERE lesson_date = block_date
  ) THEN
    RAISE EXCEPTION 'TEACHER_UNAVAILABLE';
  END IF;

  -- Для загруженной публикации отсутствие списка студентов не означает пустую группу.
  -- Новое назначение по-прежнему требует подтверждённой вместимости и состава группы.
  IF EXISTS (
    SELECT FROM actual_lesson a JOIN group_size z USING (group_id) JOIN room r USING (room_id)
    JOIN lesson_occurrence o USING (occurrence_id)
    WHERE z.students > r.capacity OR (
      NOT (o.display_data ? 'eventKey') AND (z.students = 0 OR r.capacity IS NULL)
    )
  ) THEN
    RAISE EXCEPTION 'ROOM_CAPACITY_OR_EMPTY_GROUP';
  END IF;

  IF EXISTS (
    SELECT FROM actual_lesson a JOIN room r USING (room_id)
    LEFT JOIN schedule_load_snapshot l USING (schedule_id, discipline_id, lesson_type)
    WHERE l.load_id IS NULL OR (
      l.required_room_type IS NOT NULL AND l.required_room_type IS DISTINCT FROM r.room_type
    )
  ) THEN
    RAISE EXCEPTION 'LOAD_OR_ROOM_TYPE';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION reserve_lessons(ids bigint[] DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, timetable AS $$
BEGIN
  -- Одна бронь на общий ресурс независимо от количества групп в опубликованном потоке.
  -- После замены версии владельцем брони может стать другая группа того же потока.
  DELETE FROM lesson_reservation r USING lesson_occurrence o
  WHERE r.occurrence_id = o.occurrence_id
    AND (ids IS NULL OR o.schedule_id = ANY(ids) OR o.original_data ? 'eventKey');

  INSERT INTO lesson_reservation (occurrence_id, lesson_date, slot_id, resource_kind, resource_id)
  SELECT min(a.occurrence_id), a.lesson_date, a.slot_id, v.kind, v.id
  FROM lesson_teacher a
  JOIN lesson_occurrence o USING (occurrence_id)
  CROSS JOIN LATERAL (
    SELECT 'teacher' AS kind, a.teacher_id AS id
    UNION ALL SELECT 'room', a.room_id WHERE NOT coalesce((o.display_data->>'noRoom')::boolean, false)
    UNION ALL SELECT 'group', member_id FROM group_tree WHERE root_id = a.group_id
  ) v
  WHERE ids IS NULL OR a.schedule_id = ANY(ids) OR o.original_data ? 'eventKey'
  GROUP BY a.lesson_date, a.slot_id, v.kind, v.id,
           CASE WHEN a.event_key IS NULL THEN a.occurrence_id END;

  PERFORM validate_resources();
END $$;
