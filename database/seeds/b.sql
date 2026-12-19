SET LOCAL search_path = timetable, pg_catalog;
INSERT INTO academic_term(academic_year,semester,starts_on,ends_on)
VALUES ('2026/2027',1,'2026-08-31','2026-12-26');
INSERT INTO time_slot VALUES (1,1,'08:00','09:35'),(2,2,'09:45','11:20'),
 (3,3,'11:40','13:15'),(4,4,'13:25','15:00'),(5,5,'15:20','16:55');
INSERT INTO building(name,address) VALUES
 ('Главный корпус','Университетская, 1'),('Второй корпус','Университетская, 2');
INSERT INTO room(building_id,number,capacity,room_type) VALUES
 (1,'101',24,'GENERAL'),(1,'102',36,'LECTURE'),(1,'201',16,'COMPUTER'),
 (1,'202',16,'COMPUTER'),(2,'201',32,'COMPUTER');
INSERT INTO academic_group(name,course,specialty,parent_group_id) VALUES
 ('Г',2,'Компьютерная безопасность',NULL),('Г-1',2,'Компьютерная безопасность',1),
 ('Г-2',2,'Компьютерная безопасность',1),('Д',2,'Программная инженерия',NULL);
INSERT INTO discipline(name,short_name,hours)
VALUES ('Базы данных','БД',36),('Сети','Сети',36);
INSERT INTO person(full_name,email) VALUES
 ('Анна Викторовна Морозова','teacher1@example.test'),
 ('Илья Олегович Романов','teacher2@example.test'),
 ('Софья Ивановна Орлова','teacher3@example.test');
INSERT INTO teacher(person_id,department,position) VALUES
 (1,'Информатика','Доцент'),(2,'Информатика','Старший преподаватель'),(3,'Компьютерные сети','Доцент');
INSERT INTO teacher_discipline VALUES (1,1),(2,1),(3,2);
INSERT INTO teacher_block(teacher_id,slot_id,block_date,reason)
VALUES(1,5,'2026-09-02','Заседание кафедры');
INSERT INTO person(full_name,email)
SELECT (ARRAY['Алексей','Денис','Егор','Иван','Максим','Павел','Роман'])[(n-1)%7+1] || ' ' ||
       (ARRAY['Ковалёв','Громов','Лебедев','Волков','Зайцев','Новик'])[(n-1)/7+1],
       'student'||n||'@example.test'
FROM generate_series(1,42) AS x(n) ORDER BY n;
INSERT INTO student(person_id,student_number,group_id)
SELECT n+3,'БИЛ-'||n,CASE WHEN n<=15 THEN 2 WHEN n<=30 THEN 3 ELSE 4 END
FROM generate_series(1,42) AS x(n);
INSERT INTO person(full_name,email) VALUES ('Администратор расписания','admin@example.test');
INSERT INTO administrator(person_id,admin_level) SELECT person_id,3 FROM person WHERE email='admin@example.test';
INSERT INTO study_load(group_id,term_id,discipline_id,lesson_type,pair_count,required_room_type)
VALUES (1,1,1,'LECTURE',10,NULL),(2,1,1,'LAB',8,'COMPUTER'),
       (3,1,1,'LAB',8,'COMPUTER'),(4,1,2,'PRACTICE',4,NULL);
