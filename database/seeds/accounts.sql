SET LOCAL search_path=timetable,pg_catalog;
INSERT INTO person(full_name,email) VALUES('Диспетчер расписания','dispatcher@example.test');
INSERT INTO user_account(person_id,login,password_hash,role)
SELECT p.person_id,a.login,a.hash,a.role::user_role FROM person p JOIN
 (VALUES ('admin','ADMIN','@ADMIN_HASH@'),('dispatcher','DISPATCHER','@DISPATCHER_HASH@'),
         ('teacher1','TEACHER','@TEACHER_HASH@'),('student1','STUDENT','@STUDENT_HASH@'))
 AS a(login,role,hash) ON p.email=a.login||'@example.test';
