-- Frozen copy of the 17-table lab schema, before cluster-wide grants.
CREATE SCHEMA timetable;
SET LOCAL search_path = timetable, pg_catalog;

CREATE TYPE week_type AS ENUM ('ALL', 'ODD', 'EVEN');
CREATE TYPE schedule_status AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');
CREATE TYPE lesson_type AS ENUM
  ('LECTURE', 'PRACTICE', 'LAB', 'SEMINAR', 'CONSULTATION', 'EXAM', 'CREDIT');
CREATE TYPE room_type AS ENUM ('LECTURE', 'LAB', 'COMPUTER', 'GENERAL', 'SPORT');
CREATE TYPE user_role AS ENUM ('STUDENT', 'TEACHER', 'DISPATCHER', 'ADMIN');

CREATE TABLE person (
    person_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    full_name varchar(150) NOT NULL,
    email varchar(254) UNIQUE,
    phone varchar(30)
);
CREATE TABLE academic_group (
    group_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name varchar(40) NOT NULL UNIQUE,
    course smallint NOT NULL CHECK (course BETWEEN 1 AND 6),
    specialty varchar(160) NOT NULL,
    parent_group_id bigint REFERENCES academic_group ON DELETE RESTRICT,
    CHECK (parent_group_id IS DISTINCT FROM group_id)
);
CREATE TABLE student (
    person_id bigint PRIMARY KEY REFERENCES person ON DELETE CASCADE,
    student_number varchar(30) NOT NULL UNIQUE,
    group_id bigint NOT NULL REFERENCES academic_group ON DELETE RESTRICT
);
CREATE TABLE teacher (
    person_id bigint PRIMARY KEY REFERENCES person ON DELETE CASCADE,
    department varchar(120) NOT NULL,
    position varchar(80) NOT NULL
);
CREATE TABLE administrator (
    person_id bigint PRIMARY KEY REFERENCES person ON DELETE CASCADE,
    admin_level smallint NOT NULL CHECK (admin_level BETWEEN 1 AND 3)
);
CREATE TABLE user_account (
    account_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    person_id bigint NOT NULL REFERENCES person ON DELETE CASCADE,
    login varchar(60) NOT NULL UNIQUE,
    password_hash text NOT NULL CHECK (length(password_hash) > 0),
    role user_role NOT NULL,
    is_active boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX ux_account_active ON user_account (person_id) WHERE is_active;

CREATE TABLE discipline (
    discipline_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name varchar(180) NOT NULL UNIQUE,
    short_name varchar(40) NOT NULL,
    hours integer NOT NULL CHECK (hours > 0)
);
CREATE TABLE teacher_discipline (
    teacher_id bigint REFERENCES teacher ON DELETE RESTRICT,
    discipline_id bigint REFERENCES discipline ON DELETE RESTRICT,
    PRIMARY KEY (teacher_id, discipline_id)
);
CREATE TABLE building (
    building_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name varchar(100) NOT NULL UNIQUE,
    address varchar(200) NOT NULL
);
CREATE TABLE room (
    room_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    building_id bigint NOT NULL REFERENCES building ON DELETE RESTRICT,
    number varchar(20) NOT NULL,
    capacity integer NOT NULL CHECK (capacity > 0),
    room_type room_type NOT NULL,
    UNIQUE (building_id, number)
);
CREATE TABLE time_slot (
    slot_id smallint PRIMARY KEY CHECK (slot_id > 0),
    lesson_no smallint NOT NULL UNIQUE CHECK (lesson_no > 0),
    start_time time(0) NOT NULL,
    end_time time(0) NOT NULL CHECK (end_time > start_time),
    EXCLUDE USING gist (
      tsrange(DATE '2000-01-01' + start_time, DATE '2000-01-01' + end_time) WITH &&
    )
);
CREATE TABLE academic_term (
    term_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    academic_year varchar(9) NOT NULL CHECK (academic_year ~ '^[0-9]{4}/[0-9]{4}$'),
    semester smallint NOT NULL CHECK (semester IN (1, 2)),
    starts_on date NOT NULL CHECK (EXTRACT(ISODOW FROM starts_on) = 1),
    ends_on date NOT NULL CHECK (ends_on >= starts_on AND ends_on - starts_on <= 182),
    UNIQUE (academic_year, semester),
    EXCLUDE USING gist (daterange(starts_on, ends_on, '[]') WITH &&)
);
CREATE TABLE study_load (
    load_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    group_id bigint NOT NULL REFERENCES academic_group ON DELETE RESTRICT,
    term_id bigint NOT NULL REFERENCES academic_term ON DELETE RESTRICT,
    discipline_id bigint NOT NULL REFERENCES discipline ON DELETE RESTRICT,
    lesson_type lesson_type NOT NULL,
    pair_count integer NOT NULL CHECK (pair_count > 0),
    required_room_type room_type,
    UNIQUE (group_id, term_id, discipline_id, lesson_type)
);
CREATE TABLE teacher_block (
    block_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    teacher_id bigint NOT NULL REFERENCES teacher ON DELETE RESTRICT,
    slot_id smallint NOT NULL REFERENCES time_slot ON DELETE RESTRICT,
    block_date date NOT NULL,
    reason text,
    UNIQUE (teacher_id, slot_id, block_date)
);
CREATE INDEX ix_load_term ON study_load (term_id);
CREATE INDEX ix_block_date_slot ON teacher_block (block_date, slot_id);

CREATE TABLE schedule (
    schedule_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    group_id bigint NOT NULL REFERENCES academic_group ON DELETE RESTRICT,
    term_id bigint NOT NULL REFERENCES academic_term ON DELETE RESTRICT,
    status schedule_status NOT NULL DEFAULT 'DRAFT',
    published_at timestamptz,
    CHECK (status <> 'PUBLISHED' OR published_at IS NOT NULL)
);
CREATE UNIQUE INDEX ux_schedule_published ON schedule (group_id, term_id)
    WHERE status = 'PUBLISHED';

CREATE TABLE schedule_entry (
    schedule_id bigint REFERENCES schedule ON DELETE CASCADE,
    entry_no integer CHECK (entry_no > 0),
    day_of_week smallint NOT NULL CHECK (day_of_week BETWEEN 1 AND 6),
    week_type week_type NOT NULL DEFAULT 'ALL',
    slot_id smallint NOT NULL REFERENCES time_slot ON DELETE RESTRICT,
    discipline_id bigint NOT NULL,
    teacher_id bigint NOT NULL,
    room_id bigint NOT NULL REFERENCES room ON DELETE RESTRICT,
    lesson_type lesson_type NOT NULL,
    PRIMARY KEY (schedule_id, entry_no),
    FOREIGN KEY (teacher_id, discipline_id)
        REFERENCES teacher_discipline ON DELETE RESTRICT
);
CREATE TABLE schedule_change (
    change_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    schedule_id bigint NOT NULL,
    entry_no integer NOT NULL,
    lesson_date date NOT NULL,
    new_date date,
    new_slot_id smallint REFERENCES time_slot ON DELETE RESTRICT,
    new_teacher_id bigint REFERENCES teacher ON DELETE RESTRICT,
    new_room_id bigint REFERENCES room ON DELETE RESTRICT,
    new_discipline_id bigint REFERENCES discipline ON DELETE RESTRICT,
    is_cancelled boolean NOT NULL DEFAULT false,
    reason text,
    UNIQUE (schedule_id, entry_no, lesson_date),
    FOREIGN KEY (schedule_id, entry_no) REFERENCES schedule_entry ON DELETE CASCADE,
    CHECK (
      (is_cancelled AND num_nonnulls(new_date, new_slot_id, new_teacher_id, new_room_id,
                                     new_discipline_id) = 0)
      OR
      (NOT is_cancelled AND num_nonnulls(new_date, new_slot_id, new_teacher_id, new_room_id,
                                         new_discipline_id) > 0)
    )
);
CREATE INDEX ix_group_parent ON academic_group (parent_group_id);
CREATE INDEX ix_student_group ON student (group_id);
CREATE INDEX ix_assignment_discipline ON teacher_discipline (discipline_id);
CREATE INDEX ix_schedule_group_term ON schedule (group_id, term_id);
CREATE INDEX ix_schedule_term ON schedule (term_id);
CREATE INDEX ix_entry_teacher ON schedule_entry (teacher_id, discipline_id, day_of_week, slot_id);
CREATE INDEX ix_entry_room ON schedule_entry (room_id, day_of_week, slot_id);
CREATE INDEX ix_entry_slot ON schedule_entry (slot_id);
CREATE INDEX ix_change_date ON schedule_change (lesson_date);
CREATE INDEX ix_change_new_date ON schedule_change (new_date) WHERE new_date IS NOT NULL;

CREATE FUNCTION weeks_overlap(a week_type, b week_type) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT
RETURN a = 'ALL' OR b = 'ALL' OR a = b;

CREATE FUNCTION occurs_on(d date, first_day date, last_day date,
                          weekday smallint, parity week_type)
RETURNS boolean LANGUAGE sql IMMUTABLE STRICT
RETURN d BETWEEN first_day AND last_day
   AND EXTRACT(ISODOW FROM d) = weekday
   AND (parity = 'ALL' OR (((d - first_day) / 7) % 2 = 0) = (parity = 'ODD'));

-- One row per effective occurrence; cancelled rows are omitted.
CREATE VIEW actual_lesson AS
SELECT e.schedule_id, e.entry_no, s.group_id, s.term_id, g.d AS original_date,
       COALESCE(c.new_date, g.d) AS lesson_date,
       COALESCE(c.new_slot_id, e.slot_id) AS slot_id,
       COALESCE(c.new_teacher_id, e.teacher_id) AS teacher_id,
       COALESCE(c.new_discipline_id, e.discipline_id) AS discipline_id,
       COALESCE(c.new_room_id, e.room_id) AS room_id, e.lesson_type
FROM schedule s
JOIN academic_term t USING (term_id)
JOIN schedule_entry e USING (schedule_id)
CROSS JOIN LATERAL (
    SELECT t.starts_on + day_offset AS d
    FROM generate_series(0, t.ends_on - t.starts_on) AS days(day_offset)
    WHERE occurs_on(t.starts_on + day_offset, t.starts_on, t.ends_on,
                    e.day_of_week, e.week_type)
) g
LEFT JOIN schedule_change c ON (c.schedule_id, c.entry_no, c.lesson_date)
                            = (e.schedule_id, e.entry_no, g.d)
WHERE s.status = 'PUBLISHED' AND c.is_cancelled IS NOT TRUE;

-- Lock before modifying the calendar so validation sees other committed edits.
CREATE FUNCTION lock_calendar() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, timetable, pg_temp AS $$
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Calendar writes require READ COMMITTED';
    END IF;
    PERFORM pg_advisory_xact_lock(134, 16);
    RETURN NULL;
END;
$$;

CREATE FUNCTION check_group_tree() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, timetable, pg_temp AS $$
BEGIN
    IF EXISTS (
        WITH RECURSIVE links(origin, ancestor) AS (
            SELECT group_id, parent_group_id FROM academic_group
            WHERE parent_group_id IS NOT NULL
            UNION
            SELECT l.origin, g.parent_group_id FROM links l
            JOIN academic_group g ON g.group_id = l.ancestor
            WHERE g.parent_group_id IS NOT NULL
        )
        SELECT FROM links WHERE origin = ancestor
    ) THEN RAISE EXCEPTION 'Cycle in the academic group hierarchy'; END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER group_lock BEFORE INSERT OR UPDATE OR DELETE ON academic_group
FOR EACH STATEMENT EXECUTE FUNCTION lock_calendar();
CREATE TRIGGER group_tree AFTER INSERT OR UPDATE ON academic_group
FOR EACH STATEMENT EXECUTE FUNCTION check_group_tree();

CREATE FUNCTION schedule_lifecycle() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, timetable, pg_temp AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.status <> 'DRAFT' THEN
            RAISE EXCEPTION 'Only draft schedules can be deleted';
        END IF;
        RETURN OLD;
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'DRAFT' THEN RAISE EXCEPTION 'Create a draft first'; END IF;
    ELSE
        IF OLD.status <> 'DRAFT' AND
            (NEW.group_id, NEW.term_id) IS DISTINCT FROM (OLD.group_id, OLD.term_id) THEN
            RAISE EXCEPTION 'The group and term of a published version cannot be changed';
        END IF;
        IF (OLD.status = 'ARCHIVED' AND NEW.status <> 'ARCHIVED') OR
           (OLD.status = 'PUBLISHED' AND NEW.status = 'DRAFT') OR
           (OLD.status = 'DRAFT' AND NEW.status = 'ARCHIVED') THEN
            RAISE EXCEPTION 'Invalid schedule status transition';
        END IF;
    END IF;
    IF NEW.status = 'DRAFT' THEN
        NEW.published_at := NULL;
    ELSIF OLD.status = 'DRAFT' THEN
        NEW.published_at := CURRENT_TIMESTAMP;
    ELSE
        NEW.published_at := OLD.published_at;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER schedule_lifecycle_row BEFORE INSERT OR UPDATE OR DELETE ON schedule
FOR EACH ROW EXECUTE FUNCTION schedule_lifecycle();

CREATE FUNCTION entry_in_draft() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, timetable, pg_temp AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        IF EXISTS (SELECT FROM schedule WHERE schedule_id = OLD.schedule_id AND status <> 'DRAFT') THEN
            RAISE EXCEPTION 'Published or archived entries cannot be edited';
        END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF EXISTS (SELECT FROM schedule WHERE schedule_id = NEW.schedule_id AND status <> 'DRAFT') THEN
        RAISE EXCEPTION 'Edit a draft or add a dated change';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER draft_entry_row BEFORE INSERT OR UPDATE OR DELETE ON schedule_entry
FOR EACH ROW EXECUTE FUNCTION entry_in_draft();

CREATE FUNCTION change_in_published() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, timetable, pg_temp AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        IF EXISTS (SELECT FROM schedule WHERE schedule_id = OLD.schedule_id AND status <> 'PUBLISHED') THEN
            RAISE EXCEPTION 'Only changes to published schedules can be edited';
        END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF NOT EXISTS (SELECT FROM schedule WHERE schedule_id = NEW.schedule_id AND status = 'PUBLISHED') THEN
        RAISE EXCEPTION 'Dated changes require a published schedule';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER published_change_row BEFORE INSERT OR UPDATE OR DELETE ON schedule_change
FOR EACH ROW EXECUTE FUNCTION change_in_published();

CREATE FUNCTION validate_calendar() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, timetable, pg_temp AS $$
BEGIN
    IF EXISTS (
        SELECT FROM schedule s WHERE s.status = 'PUBLISHED'
        AND NOT EXISTS (SELECT FROM schedule_entry e WHERE e.schedule_id = s.schedule_id)
    ) THEN RAISE EXCEPTION 'Cannot publish an empty schedule'; END IF;
    IF EXISTS (
        SELECT FROM schedule_entry a JOIN schedule_entry b
        ON a.schedule_id = b.schedule_id AND a.entry_no < b.entry_no
           AND a.day_of_week = b.day_of_week AND a.slot_id = b.slot_id
           AND weeks_overlap(a.week_type, b.week_type)
    ) THEN RAISE EXCEPTION 'A group has overlapping entries in its base schedule'; END IF;
    IF EXISTS (
        SELECT FROM schedule_change c
        JOIN schedule_entry e USING (schedule_id, entry_no)
        JOIN schedule s USING (schedule_id)
        JOIN academic_term t USING (term_id)
        WHERE NOT occurs_on(c.lesson_date, t.starts_on, t.ends_on, e.day_of_week, e.week_type)
           OR (c.new_date IS NOT NULL AND
                 (c.new_date NOT BETWEEN t.starts_on AND t.ends_on
                  OR EXTRACT(ISODOW FROM c.new_date) = 7))
           OR (NOT c.is_cancelled AND NOT EXISTS (
              SELECT FROM teacher_discipline td
              WHERE (td.teacher_id, td.discipline_id) =
                    (COALESCE(c.new_teacher_id, e.teacher_id),
                     COALESCE(c.new_discipline_id, e.discipline_id))
           ))
    ) THEN RAISE EXCEPTION 'Invalid change date or teacher assignment'; END IF;
    IF EXISTS (
        SELECT FROM actual_lesson l
        CROSS JOIN LATERAL (VALUES ('group', l.group_id),
                                   ('teacher', l.teacher_id), ('room', l.room_id)) r(kind, id)
        GROUP BY l.lesson_date, l.slot_id, r.kind, r.id
        HAVING count(*) > 1
    ) THEN RAISE EXCEPTION 'Group, teacher or room conflict in the published calendar'; END IF;
    IF EXISTS (
        SELECT FROM actual_lesson l
        JOIN teacher_block b ON (b.teacher_id, b.slot_id, b.block_date)
                              = (l.teacher_id, l.slot_id, l.lesson_date)
    ) THEN RAISE EXCEPTION 'Teacher unavailable in the published calendar'; END IF;
    RETURN NULL;
END;
$$;
DO $$
DECLARE tbl text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['academic_term', 'schedule', 'schedule_entry',
                               'schedule_change', 'teacher_discipline', 'teacher_block'] LOOP
        EXECUTE format('CREATE TRIGGER calendar_lock BEFORE INSERT OR UPDATE OR DELETE ON %I
                        FOR EACH STATEMENT EXECUTE FUNCTION lock_calendar()', tbl);
        EXECUTE format('CREATE TRIGGER calendar_check AFTER INSERT OR UPDATE OR DELETE ON %I
                        FOR EACH STATEMENT EXECUTE FUNCTION validate_calendar()', tbl);
    END LOOP;
END;
$$;
CREATE PROCEDURE publish_schedule(p_schedule_id bigint)
LANGUAGE plpgsql SET search_path = pg_catalog, timetable, pg_temp AS $$
BEGIN
    UPDATE schedule SET status = 'PUBLISHED'
    WHERE schedule_id = p_schedule_id AND status = 'DRAFT';
    IF NOT FOUND THEN RAISE EXCEPTION 'Draft % not found', p_schedule_id; END IF;
END;
$$;

CREATE VIEW published_schedule AS
SELECT s.schedule_id, e.entry_no, s.group_id, s.term_id, t.academic_year, t.semester,
       g.name AS group_name, e.day_of_week, e.week_type, ts.lesson_no,
       ts.start_time, ts.end_time, d.name AS discipline, p.full_name AS teacher,
       b.name AS building, r.number AS room, e.lesson_type
FROM schedule s JOIN academic_term t USING (term_id)
JOIN academic_group g USING (group_id)
JOIN schedule_entry e USING (schedule_id) JOIN time_slot ts USING (slot_id)
JOIN discipline d USING (discipline_id) JOIN person p ON p.person_id = e.teacher_id
JOIN room r USING (room_id) JOIN building b USING (building_id)
WHERE s.status = 'PUBLISHED';

