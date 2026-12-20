SET LOCAL search_path = timetable, pg_catalog;

-- Идентификаторы совпадают со значениями в форме расписания ГрГУ.
CREATE TABLE faculty (
  faculty_id bigint PRIMARY KEY,
  name varchar(150) UNIQUE NOT NULL
);

INSERT INTO faculty (faculty_id, name) VALUES
  (3952, 'Военный факультет'),
  (4908, 'Инженерный факультет'),
  (11, 'Педагогический факультет'),
  (6, 'Факультет биологии и экологии'),
  (4217, 'Факультет искусств и дизайна'),
  (5211, 'Факультет истории, коммуникации и туризма'),
  (3, 'Факультет математики и информатики'),
  (2280, 'Факультет психологии'),
  (2, 'Факультет физической культуры'),
  (30, 'Факультет экономики и управления'),
  (4673, 'Физико-технический факультет'),
  (8, 'Филологический факультет'),
  (10, 'Юридический факультет');

-- Учебные наборы и ранее загруженные группы относятся к ФМиИ.
ALTER TABLE academic_group
  ADD COLUMN faculty_id bigint NOT NULL DEFAULT 3 REFERENCES faculty,
  ADD UNIQUE (group_id, faculty_id),
  ADD FOREIGN KEY (parent_group_id, faculty_id) REFERENCES academic_group (group_id, faculty_id)
    DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX groups_by_faculty_course ON academic_group (faculty_id, course, name);
