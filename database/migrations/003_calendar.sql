SET LOCAL search_path = timetable, pg_catalog;
CREATE VIEW group_tree AS
WITH RECURSIVE tree(root_id,member_id) AS (
  SELECT group_id,group_id FROM academic_group
  UNION
  SELECT t.root_id,g.group_id FROM tree t JOIN academic_group g ON g.parent_group_id=t.member_id
) SELECT * FROM tree;
CREATE VIEW group_size AS
SELECT root_id AS group_id,count(s.person_id)::integer AS students
FROM group_tree t LEFT JOIN student s ON s.group_id=t.member_id GROUP BY root_id;

CREATE VIEW expanded_entry AS
SELECT s.schedule_id,s.group_id,s.term_id,e.entry_no,e.load_id,e.lesson_type,
       e.teacher_id,e.discipline_id,e.room_id,e.slot_id,t.starts_on + n AS original_date
FROM schedule s JOIN academic_term t USING(term_id) JOIN schedule_entry e USING(schedule_id)
CROSS JOIN LATERAL generate_series(0,t.ends_on-t.starts_on) AS x(n)
WHERE (e.single_date=t.starts_on+n OR (e.single_date IS NULL AND
       occurs_on(t.starts_on+n,t.starts_on,t.ends_on,e.day_of_week,e.week_type)));

CREATE TABLE lesson_occurrence (
  occurrence_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  schedule_id bigint NOT NULL, entry_no integer NOT NULL,
  original_date date NOT NULL, lesson_date date NOT NULL,
  slot_id smallint NOT NULL REFERENCES time_slot,
  teacher_id bigint NOT NULL REFERENCES teacher,
  discipline_id bigint NOT NULL REFERENCES discipline,
  room_id bigint NOT NULL REFERENCES room,
  lesson_type lesson_type NOT NULL, is_cancelled boolean NOT NULL,
  original_data jsonb NOT NULL, display_data jsonb NOT NULL,
  UNIQUE(schedule_id,entry_no,original_date),
  FOREIGN KEY(schedule_id,entry_no) REFERENCES schedule_entry
);
CREATE INDEX occurrence_version_date ON lesson_occurrence(schedule_id,lesson_date,slot_id);
CREATE TABLE lesson_reservation (
  occurrence_id bigint NOT NULL REFERENCES lesson_occurrence ON DELETE CASCADE,
  lesson_date date NOT NULL, slot_id smallint NOT NULL REFERENCES time_slot,
  resource_kind text NOT NULL CHECK(resource_kind IN ('group','room','teacher')),
  resource_id bigint NOT NULL,
  PRIMARY KEY(lesson_date,slot_id,resource_kind,resource_id)
);
CREATE INDEX reservation_lookup ON lesson_reservation(resource_kind,resource_id,lesson_date);
CREATE INDEX reservation_lesson ON lesson_reservation(occurrence_id);

CREATE VIEW actual_lesson AS
SELECT o.schedule_id,o.entry_no,s.group_id,s.term_id,o.original_date,o.lesson_date,
       o.slot_id,o.teacher_id,o.discipline_id,o.room_id,o.lesson_type,o.occurrence_id
FROM lesson_occurrence o JOIN schedule s USING(schedule_id)
WHERE s.status='PUBLISHED' AND NOT o.is_cancelled;

CREATE FUNCTION lesson_labels(g bigint, t bigint, d bigint, r bigint, sl smallint)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,timetable AS $$
 SELECT jsonb_build_object('group',ag.name,'teacher',p.full_name,'discipline',ds.name,
        'building',b.name,'room',rm.number,'lessonNo',ts.lesson_no,
        'startTime',ts.start_time,'endTime',ts.end_time)
 FROM academic_group ag,person p,discipline ds,time_slot ts,room rm JOIN building b USING(building_id)
 WHERE ag.group_id=g AND p.person_id=t AND ds.discipline_id=d AND rm.room_id=r AND ts.slot_id=sl
$$;

-- Null scope is used only for the initial import. A change targets one original date.
CREATE FUNCTION materialize_lessons(v bigint DEFAULT NULL, en integer DEFAULT NULL, od date DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,timetable AS $$
BEGIN
  INSERT INTO lesson_occurrence(schedule_id,entry_no,original_date,lesson_date,slot_id,teacher_id,
     discipline_id,room_id,lesson_type,is_cancelled,original_data,display_data)
  SELECT e.schedule_id,e.entry_no,e.original_date,coalesce(c.new_date,e.original_date),
    coalesce(c.new_slot_id,e.slot_id),coalesce(c.new_teacher_id,e.teacher_id),
    coalesce(c.new_discipline_id,e.discipline_id),coalesce(c.new_room_id,e.room_id),
    e.lesson_type,coalesce(c.is_cancelled,false),
    lesson_labels(e.group_id,e.teacher_id,e.discipline_id,e.room_id,e.slot_id) ||
    jsonb_build_object('teacherId',e.teacher_id,'disciplineId',e.discipline_id,
                       'roomId',e.room_id,'slotId',e.slot_id),
    lesson_labels(e.group_id,coalesce(c.new_teacher_id,e.teacher_id),
      coalesce(c.new_discipline_id,e.discipline_id),coalesce(c.new_room_id,e.room_id),
      coalesce(c.new_slot_id,e.slot_id))
  FROM expanded_entry e JOIN schedule s USING(schedule_id)
  LEFT JOIN schedule_change c ON (c.schedule_id,c.entry_no,c.lesson_date)=
                                  (e.schedule_id,e.entry_no,e.original_date)
  WHERE s.status<>'DRAFT' AND (v IS NULL OR e.schedule_id=v)
    AND (en IS NULL OR e.entry_no=en) AND (od IS NULL OR e.original_date=od)
  ON CONFLICT(schedule_id,entry_no,original_date) DO UPDATE SET
    lesson_date=excluded.lesson_date, slot_id=excluded.slot_id,teacher_id=excluded.teacher_id,
    discipline_id=excluded.discipline_id,room_id=excluded.room_id,is_cancelled=excluded.is_cancelled,
    display_data=excluded.display_data;
  IF od IS NOT NULL AND NOT FOUND THEN RAISE EXCEPTION 'UNKNOWN_ORIGINAL_DATE'; END IF;
END $$;

CREATE FUNCTION validate_resources() RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,timetable AS $$
BEGIN
 IF EXISTS (
   SELECT FROM actual_lesson a JOIN academic_term t USING(term_id)
   WHERE a.lesson_date NOT BETWEEN t.starts_on AND t.ends_on OR extract(isodow FROM a.lesson_date)=7
 ) THEN RAISE EXCEPTION 'OUTSIDE_CALENDAR'; END IF;
 IF EXISTS (
   SELECT FROM actual_lesson a LEFT JOIN teacher_discipline td USING(teacher_id,discipline_id)
   WHERE td.teacher_id IS NULL
 ) THEN RAISE EXCEPTION 'NO_TEACHER_PERMISSION'; END IF;
 IF EXISTS (
   SELECT FROM actual_lesson a JOIN teacher_block b
    ON (a.teacher_id,a.slot_id,a.lesson_date)=(b.teacher_id,b.slot_id,b.block_date)
 ) THEN RAISE EXCEPTION 'TEACHER_UNAVAILABLE'; END IF;
 IF EXISTS (
   SELECT FROM actual_lesson a JOIN group_size z USING(group_id) JOIN room r USING(room_id)
   WHERE z.students=0 OR z.students>r.capacity
 ) THEN RAISE EXCEPTION 'ROOM_CAPACITY_OR_EMPTY_GROUP'; END IF;
 IF EXISTS (
   SELECT FROM actual_lesson a JOIN room r USING(room_id)
   LEFT JOIN schedule_load_snapshot l USING(schedule_id,discipline_id,lesson_type)
   WHERE l.load_id IS NULL OR (l.required_room_type IS NOT NULL AND l.required_room_type<>r.room_type)
 ) THEN RAISE EXCEPTION 'LOAD_OR_ROOM_TYPE'; END IF;
END $$;

CREATE FUNCTION reserve_lessons(ids bigint[] DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,timetable AS $$
BEGIN
 DELETE FROM lesson_reservation r USING lesson_occurrence o
 WHERE r.occurrence_id=o.occurrence_id AND (ids IS NULL OR o.schedule_id=ANY(ids));
 INSERT INTO lesson_reservation(occurrence_id,lesson_date,slot_id,resource_kind,resource_id)
 SELECT a.occurrence_id,a.lesson_date,a.slot_id,v.kind,v.id FROM actual_lesson a
 CROSS JOIN LATERAL (
    VALUES ('teacher',a.teacher_id),('room',a.room_id)
    UNION ALL SELECT 'group',member_id FROM group_tree WHERE root_id=a.group_id
 ) AS v(kind,id)
 WHERE ids IS NULL OR a.schedule_id=ANY(ids);
 PERFORM validate_resources();
END $$;

INSERT INTO schedule_load_snapshot
SELECT s.schedule_id,l.load_id,l.discipline_id,l.lesson_type,l.pair_count,l.required_room_type
FROM schedule s JOIN study_load l USING(group_id,term_id) WHERE status<>'DRAFT';
SELECT materialize_lessons();
SELECT reserve_lessons();

CREATE VIEW load_balance AS
WITH totals AS (
 SELECT schedule_id,discipline_id,lesson_type,count(*)::integer AS assigned
 FROM actual_lesson GROUP BY schedule_id,discipline_id,lesson_type
)
SELECT s.schedule_id,s.group_id,s.term_id,l.load_id,l.pair_count AS planned,
       coalesce(t.assigned,0) AS assigned,
       greatest(0,l.pair_count-coalesce(t.assigned,0)) AS missing,
       greatest(0,coalesce(t.assigned,0)-l.pair_count) AS excess
FROM schedule_load_snapshot l JOIN schedule s USING(schedule_id)
LEFT JOIN totals t USING(schedule_id,discipline_id,lesson_type)
WHERE s.status='PUBLISHED';
