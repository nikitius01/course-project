SET LOCAL search_path = timetable, pg_catalog;

-- Сначала проверяем, что в учебной базе ещё нет результатов ручной работы.
DO $$
BEGIN
  IF EXISTS (SELECT FROM audit_event)
     OR EXISTS (SELECT FROM generation_job)
     OR EXISTS (SELECT FROM operation_request)
     OR EXISTS (SELECT FROM user_account WHERE login NOT IN ('admin','dispatcher','teacher1','student1'))
  THEN
    RAISE EXCEPTION 'База содержит дополнительные данные. Импорт остановлен';
  END IF;
END $$;

TRUNCATE lesson_reservation, lesson_occurrence, schedule_load_snapshot, schedule_change,
         schedule_entry, audit_event, schedule, study_load, teacher_block, teacher_discipline,
         discipline, room, building, time_slot, academic_term;

-- Действующие профили и идентификаторы учётных записей остаются на месте.
DELETE FROM person WHERE person_id NOT IN (SELECT person_id FROM user_account);
UPDATE academic_group SET name = 'seed-' || group_id, parent_group_id = NULL;

INSERT INTO academic_group (name, course, specialty)
SELECT DISTINCT item->>'audience', (item->>'course')::smallint,
  CASE split_part(item->>'audience', '-', 2)
    WHEN 'КБ' THEN 'Компьютерная безопасность'
    WHEN 'ИИ' THEN 'Искусственный интеллект'
    WHEN 'ПИ' THEN 'Программная инженерия'
    WHEN 'МАТ' THEN 'Математика'
    WHEN 'ПМАТ' THEN 'Прикладная математика'
    WHEN 'УИР' THEN 'Управление информационными ресурсами'
  END
FROM incoming ORDER BY 2, 1;

UPDATE student SET group_id = (SELECT group_id FROM academic_group WHERE name = 'СДП-КБ-251');
DELETE FROM academic_group WHERE name LIKE 'seed-%';

INSERT INTO academic_term (academic_year, semester, starts_on, ends_on)
VALUES ('2026/2027', 1, '2026-08-31', '2027-02-20');

INSERT INTO time_slot VALUES
  (1, 1, '08:30', '09:55'), (2, 2, '10:05', '11:30'),
  (3, 3, '11:40', '13:05'), (4, 4, '13:30', '14:55'),
  (5, 5, '15:05', '16:30'), (6, 6, '16:40', '18:05'),
  (7, 7, '18:15', '19:40'), (8, 8, '19:50', '21:15');

INSERT INTO building (name, address)
SELECT DISTINCT item->>'building', item->>'building' FROM incoming;

INSERT INTO room (building_id, number)
SELECT DISTINCT building_id, item->>'number'
FROM incoming JOIN building ON name = item->>'building';

INSERT INTO discipline (name, short_name)
SELECT DISTINCT item->>'subject', left(item->>'subject', 40) FROM incoming;

-- Не выдаём вход под именем реального сотрудника владельцу учебной учётной записи.
WITH added AS (
  INSERT INTO person (full_name)
  SELECT DISTINCT jsonb_array_elements_text(item->'teachers') FROM incoming
  RETURNING person_id
)
INSERT INTO teacher (person_id, department, position)
SELECT person_id, 'Не указана', 'Не указана' FROM added;

INSERT INTO teacher_discipline (teacher_id, discipline_id)
SELECT DISTINCT p.person_id, d.discipline_id
FROM incoming i
JOIN discipline d ON d.name = i.item->>'subject'
JOIN person p ON i.item->'teachers' ? p.full_name;

-- В нагрузке отражены только фактически полученные записи, без экстраполяции на семестр.
INSERT INTO study_load (group_id, term_id, discipline_id, lesson_type, pair_count)
SELECT group_id, term_id, discipline_id, (item->>'kind')::lesson_type, count(*)
FROM incoming JOIN academic_group g ON g.name = item->>'audience'
JOIN discipline d ON d.name = item->>'subject'
CROSS JOIN academic_term
GROUP BY 1, 2, 3, 4;

INSERT INTO schedule (group_id, term_id, author_id)
SELECT group_id, term_id, account_id
FROM academic_group CROSS JOIN academic_term CROSS JOIN user_account
WHERE login = 'dispatcher';

-- Нестандартное начало привязываем к ближайшей строке сетки, сохраняя точное время.
CREATE TEMP TABLE assignments ON COMMIT DROP AS
SELECT s.schedule_id, row_number() OVER (PARTITION BY s.schedule_id ORDER BY
         item->>'date', item->>'start', item->>'subgroup', item->>'title')::integer AS entry_no,
       item, l.load_id, l.discipline_id, l.lesson_type, r.room_id, slot.slot_id,
       ARRAY(
         SELECT p.person_id FROM person p WHERE item->'teachers' ? p.full_name ORDER BY p.full_name
       ) AS team
FROM incoming
JOIN academic_group g ON g.name = item->>'audience'
JOIN schedule s USING (group_id)
JOIN discipline d ON d.name = item->>'subject'
JOIN study_load l USING (group_id, term_id, discipline_id)
JOIN building b ON b.name = item->>'building'
JOIN room r ON r.building_id = b.building_id AND r.number = item->>'number'
CROSS JOIN LATERAL (
  SELECT slot_id FROM time_slot
  ORDER BY abs(extract(epoch FROM start_time - (item->>'start')::time)) LIMIT 1
) slot
WHERE l.lesson_type = (item->>'kind')::lesson_type;

INSERT INTO schedule_entry (
  schedule_id, entry_no, slot_id, discipline_id, teacher_id, room_id, lesson_type,
  single_date, load_id, week_type
)
SELECT schedule_id, entry_no, slot_id, discipline_id, team[1], room_id, lesson_type,
       (item->>'date')::date, load_id, NULL
FROM assignments;

INSERT INTO schedule_load_snapshot
SELECT s.schedule_id, l.load_id, l.discipline_id, l.lesson_type, l.pair_count, l.required_room_type
FROM schedule s JOIN study_load l USING (group_id, term_id);

UPDATE schedule SET status = 'PUBLISHED', published_by = author_id;
SELECT materialize_lessons();

WITH labels AS (
  SELECT schedule_id, entry_no, jsonb_build_object(
    'eventKey', item->>'eventKey',
    'sources', item->'sources',
    'sourceTitle', item->>'title',
    'sourceRoom', item->>'room',
    'noRoom', item->>'room' = '',
    'teacherIds', team,
    'teacher', item->>'staff',
    'group', (item->>'audience') || coalesce(' / ' || nullif(item->>'subgroup', ''), ''),
    'subgroup', item->>'subgroup',
    'startTime', item->>'start',
    'endTime', item->>'end'
  ) AS data
  FROM assignments
)
UPDATE lesson_occurrence o
SET display_data = o.display_data || labels.data,
    original_data = o.original_data || labels.data
FROM labels
WHERE (o.schedule_id, o.entry_no) = (labels.schedule_id, labels.entry_no);

SELECT reserve_lessons();
