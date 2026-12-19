SET LOCAL search_path = timetable, pg_catalog;

INSERT INTO academic_term (academic_year, semester, starts_on, ends_on)
VALUES ('2026/2027', 1, '2026-08-31', '2026-12-26');
INSERT INTO academic_group (name, course, specialty)
VALUES ('СДП-КБ-251', 2, 'Компьютерная безопасность'),
       ('СДП-КБ-252', 2, 'Компьютерная безопасность'),
       ('СДП-КБ-253', 2, 'Компьютерная безопасность'),
       ('СДП-ПИ-251', 2, 'Программная инженерия'),
       ('СДП-ПИ-252', 2, 'Программная инженерия'),
       ('СДП-ПИ-253', 2, 'Программная инженерия');
INSERT INTO building (name, address)
VALUES ('Главный корпус', 'ул. Ожешко, 22'), ('Учебный корпус №2', 'ул. Захарова, 32'),
       ('Учебный корпус №3', 'ул. Дзержинского, 28');
INSERT INTO room (building_id, number, capacity, room_type)
SELECT b.building_id, (100 + n)::text, 24 + 4*n,
       CASE WHEN n % 2 = 0 THEN 'COMPUTER' ELSE 'GENERAL' END::room_type
FROM building b CROSS JOIN generate_series(1, 12) AS n
ORDER BY b.building_id, n;
INSERT INTO time_slot VALUES
(1, 1, '08:00', '09:35'), (2, 2, '09:45', '11:20'),
(3, 3, '11:40', '13:15'), (4, 4, '13:25', '15:00'), (5, 5, '15:20', '16:55');

INSERT INTO discipline (name, short_name, hours)
SELECT title, 'Д' || n, 36 + 18 * (n % 4)
FROM unnest(ARRAY[
 'Базы данных','Операционные системы','Компьютерные сети','Алгоритмы',
 'Программирование','Дискретная математика','Криптография','Анализ данных',
 'Численные методы','Архитектура ЭВМ','Информационная безопасность','Логика',
 'Теория вероятностей','Математическая статистика','Web-разработка',
 'Прикладное программирование','Моделирование','Инженерия ПО','SQL',
 'Защита приложений','Тестирование','Линейная алгебра','Теория графов',
 'Распределённые системы','Основы права'
]) WITH ORDINALITY AS d(title, n)
ORDER BY n;
INSERT INTO person (full_name, email)
SELECT 'Преподаватель ' || n, 'teacher' || n || '@example.test'
FROM generate_series(1, 20) AS n ORDER BY n;
INSERT INTO teacher
SELECT person_id, 'Кафедра информатики', 'Преподаватель' FROM person;
INSERT INTO person (full_name, email)
SELECT 'Студент ' || n, 'student' || n || '@example.test'
FROM generate_series(1, 6) AS n ORDER BY n;
INSERT INTO student
SELECT p.person_id, 'БИЛ-' || g.group_id, g.group_id
FROM academic_group g JOIN person p ON p.email = 'student' || g.group_id || '@example.test';
INSERT INTO person (full_name, email)
VALUES ('Администратор расписания', 'admin@example.test');
INSERT INTO administrator
SELECT person_id, 3 FROM person WHERE email = 'admin@example.test';

-- Разрешения преподавателей на дисциплины для воспроизводимого учебного набора.
INSERT INTO teacher_discipline
SELECT t.person_id, d.discipline_id FROM teacher t CROSS JOIN discipline d;
INSERT INTO schedule (group_id, term_id)
SELECT g.group_id, t.term_id FROM academic_group g CROSS JOIN academic_term t
ORDER BY g.group_id;
-- 24 пары: 6 дней × 4 пары; для каждой пары по записи на чётную и нечётную неделю.
INSERT INTO schedule_entry
    (schedule_id, entry_no, day_of_week, week_type, slot_id, discipline_id,
     teacher_id, room_id, lesson_type)
SELECT s.schedule_id, n,
       ((n - 1) / 8 + 1)::smallint,
       CASE WHEN n % 2 = 1 THEN 'ODD' ELSE 'EVEN' END::week_type,
       (((n - 1) / 2) % 4 + 1)::smallint,
       ((n + s.group_id - 2) % 25) + 1,
       ((s.group_id + (n - 1) / 2 - 1) % 18) + 1,
       ((s.group_id + (n - 1) / 2 - 1) % 36) + 1,
       CASE WHEN n % 2 = 1 THEN 'LECTURE' ELSE 'LAB' END::lesson_type
FROM schedule s CROSS JOIN generate_series(1, 48) AS n;
UPDATE schedule SET status = 'PUBLISHED';
-- Исходная нагрузка до разовых изменений. Каждая строка календаря — одна пара.
INSERT INTO study_load (group_id, term_id, discipline_id, lesson_type, pair_count)
SELECT group_id, term_id, discipline_id, lesson_type, count(*)::integer
FROM actual_lesson
GROUP BY group_id, term_id, discipline_id, lesson_type
ORDER BY group_id, term_id, discipline_id, lesson_type;

INSERT INTO teacher_block (teacher_id, slot_id, block_date, reason)
VALUES (19, 5, DATE '2026-09-02', 'Заседание кафедры');

-- Замена в свободную аудиторию, перенос на свободную пару, отмена.
INSERT INTO schedule_change
    (schedule_id, entry_no, lesson_date, new_date, new_slot_id, new_teacher_id,
     new_room_id, is_cancelled, reason)
VALUES (1, 1, '2026-08-31', NULL, NULL, 19, 36, false, 'Разовая замена'),
       (1, 3, '2026-08-31', '2026-09-01', 5, NULL, NULL, false, 'Перенос'),
       (1, 2, '2026-09-07', NULL, NULL, NULL, NULL, true, 'Занятие отменено');
