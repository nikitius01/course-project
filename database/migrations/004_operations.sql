SET LOCAL search_path = timetable, pg_catalog;

CREATE FUNCTION verify_entry() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,timetable AS $$
BEGIN
 IF TG_OP='UPDATE' AND (OLD.schedule_id,OLD.entry_no)<>(NEW.schedule_id,NEW.entry_no)
 THEN RAISE EXCEPTION 'ENTRY_KEY_IMMUTABLE'; END IF;
 IF NOT EXISTS (
   SELECT FROM schedule s JOIN study_load l USING(group_id,term_id)
   JOIN academic_term t USING(term_id)
   WHERE s.schedule_id=NEW.schedule_id AND l.load_id=NEW.load_id
    AND (l.discipline_id,l.lesson_type)=(NEW.discipline_id,NEW.lesson_type)
    AND (NEW.single_date IS NULL OR NEW.single_date BETWEEN t.starts_on AND t.ends_on)
 ) THEN RAISE EXCEPTION 'INVALID_ENTRY_LOAD_OR_DATE'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER verify_entry_row BEFORE INSERT OR UPDATE ON schedule_entry
FOR EACH ROW EXECUTE FUNCTION verify_entry();

CREATE FUNCTION bump_draft() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,timetable AS $$
BEGIN
 UPDATE schedule SET revision=revision+1 WHERE schedule_id=coalesce(NEW.schedule_id,OLD.schedule_id)
 AND status='DRAFT';
 RETURN NULL;
END $$;
CREATE TRIGGER revision_entry AFTER INSERT OR UPDATE OR DELETE ON schedule_entry
FOR EACH ROW EXECUTE FUNCTION bump_draft();

CREATE FUNCTION publish_batch(actor bigint, key_text text, ids bigint[], revisions bigint[])
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,timetable AS $$
DECLARE
 v bigint; signature text; previous operation_request%ROWTYPE; outcome jsonb; replaced bigint[];
BEGIN
 IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'READ_COMMITTED_REQUIRED'; END IF;
 PERFORM pg_advisory_xact_lock(134,16);
 IF NOT EXISTS(SELECT FROM user_account WHERE account_id=actor AND is_active AND role='DISPATCHER')
 THEN RAISE EXCEPTION 'DISPATCHER_REQUIRED'; END IF;
 IF coalesce(length(trim(key_text)),0)=0 OR coalesce(cardinality(ids),0)=0
    OR cardinality(ids) IS DISTINCT FROM cardinality(revisions)
 THEN RAISE EXCEPTION 'INVALID_BATCH'; END IF;
 signature:=jsonb_build_array(ids,revisions)::text;
 SELECT * INTO previous FROM operation_request
 WHERE account_id=actor AND operation='publish' AND request_key=key_text;
 IF FOUND THEN
   IF previous.fingerprint<>signature THEN RAISE EXCEPTION 'REQUEST_KEY_REUSED'; END IF;
   RETURN previous.result;
 END IF;
 PERFORM 1 FROM schedule WHERE schedule_id=ANY(ids) ORDER BY schedule_id FOR UPDATE;
 IF (SELECT count(DISTINCT s.group_id) FROM unnest(ids,revisions) AS x(id,rev)
     JOIN schedule s ON s.schedule_id=x.id AND s.revision=x.rev WHERE s.status='DRAFT')<>cardinality(ids)
    OR (SELECT count(DISTINCT term_id) FROM schedule WHERE schedule_id=ANY(ids))<>1
 THEN RAISE EXCEPTION 'STALE_OR_INVALID_DRAFT'; END IF;
 IF EXISTS (SELECT FROM schedule s WHERE s.schedule_id=ANY(ids)
    AND NOT EXISTS(SELECT FROM schedule_entry e WHERE e.schedule_id=s.schedule_id))
 THEN RAISE EXCEPTION 'EMPTY_SCHEDULE'; END IF;
 IF EXISTS (SELECT FROM schedule_entry e JOIN schedule s USING(schedule_id)
    JOIN study_load l USING(load_id) WHERE e.schedule_id=ANY(ids)
    AND (s.group_id,s.term_id,e.discipline_id,e.lesson_type)
     IS DISTINCT FROM (l.group_id,l.term_id,l.discipline_id,l.lesson_type))
 THEN RAISE EXCEPTION 'STALE_LOAD'; END IF;
 SELECT array_agg(old.schedule_id) INTO replaced
 FROM schedule old JOIN schedule draft USING(group_id,term_id)
 WHERE old.status='PUBLISHED' AND draft.schedule_id=ANY(ids);
 -- Never silently lose an existing exception. The API must resolve it before replacement.
 IF EXISTS (SELECT FROM schedule_change WHERE schedule_id=ANY(replaced))
 THEN RAISE EXCEPTION 'UNRESOLVED_CHANGES'; END IF;
 UPDATE schedule SET status='ARCHIVED',revision=revision+1 WHERE schedule_id=ANY(replaced);
 INSERT INTO schedule_load_snapshot
 SELECT s.schedule_id,l.load_id,l.discipline_id,l.lesson_type,l.pair_count,l.required_room_type
 FROM schedule s JOIN study_load l USING(group_id,term_id) WHERE s.schedule_id=ANY(ids);
 UPDATE schedule SET status='PUBLISHED',published_by=actor,revision=revision+1
 WHERE schedule_id=ANY(ids);
 FOREACH v IN ARRAY ids LOOP
   PERFORM materialize_lessons(v);
 END LOOP;
 IF EXISTS(SELECT FROM load_balance WHERE schedule_id=ANY(ids) AND (missing>0 OR excess>0))
 THEN RAISE EXCEPTION 'PLAN_MISMATCH'; END IF;
 PERFORM reserve_lessons(ids || coalesce(replaced,ARRAY[]::bigint[]));
 INSERT INTO audit_event(actor_id,action,group_id,schedule_id,after_data)
 SELECT actor,'PUBLISH',group_id,schedule_id,jsonb_build_object('revision',revision)
 FROM schedule WHERE schedule_id=ANY(ids);
 outcome:=jsonb_build_object('published',ids,'archived',coalesce(replaced,ARRAY[]::bigint[]));
 INSERT INTO operation_request(account_id,operation,request_key,fingerprint,result)
 VALUES(actor,'publish',key_text,signature,outcome);
 RETURN outcome;
END $$;

CREATE FUNCTION apply_change() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,timetable AS $$
DECLARE c schedule_change%ROWTYPE; a bigint;
BEGIN
 IF TG_OP='UPDATE' AND (OLD.schedule_id,OLD.entry_no,OLD.lesson_date)
   IS DISTINCT FROM (NEW.schedule_id,NEW.entry_no,NEW.lesson_date)
 THEN RAISE EXCEPTION 'CHANGE_KEY_IMMUTABLE'; END IF;
 IF TG_OP='DELETE' THEN c:=OLD; ELSE c:=NEW; END IF;
 a:=nullif(current_setting('app.actor_id',true),'')::bigint;
 IF NOT EXISTS (SELECT FROM user_account WHERE account_id=a AND role='DISPATCHER' AND is_active)
 THEN RAISE EXCEPTION 'DISPATCHER_REQUIRED'; END IF;
 IF TG_OP<>'DELETE' AND NOT c.is_cancelled AND EXISTS(
   SELECT FROM schedule_entry e WHERE (e.schedule_id,e.entry_no)=(c.schedule_id,c.entry_no)
    AND coalesce(c.new_date,c.lesson_date)=c.lesson_date
    AND coalesce(c.new_slot_id,e.slot_id)=e.slot_id
    AND coalesce(c.new_teacher_id,e.teacher_id)=e.teacher_id
    AND coalesce(c.new_discipline_id,e.discipline_id)=e.discipline_id
    AND coalesce(c.new_room_id,e.room_id)=e.room_id)
 THEN RAISE EXCEPTION 'EMPTY_CHANGE'; END IF;
 PERFORM materialize_lessons(c.schedule_id,c.entry_no,c.lesson_date);
 PERFORM reserve_lessons(ARRAY[c.schedule_id]);
 UPDATE schedule SET revision=revision+1 WHERE schedule_id=c.schedule_id;
 INSERT INTO audit_event(actor_id,action,group_id,schedule_id,before_data,after_data)
 SELECT a,'CHANGE_'||TG_OP,group_id,schedule_id,to_jsonb(OLD),to_jsonb(NEW)
 FROM schedule WHERE schedule_id=c.schedule_id;
 RETURN NULL;
END $$;
CREATE TRIGGER project_change AFTER INSERT OR UPDATE OR DELETE ON schedule_change
FOR EACH ROW EXECUTE FUNCTION apply_change();

CREATE FUNCTION recheck_calendar() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,timetable AS $$
BEGIN
 IF TG_TABLE_NAME='academic_group' THEN
   PERFORM reserve_lessons();
 ELSIF TG_TABLE_NAME IN ('student','teacher_discipline','teacher_block','room') THEN
   PERFORM validate_resources();
 END IF;
 UPDATE calendar_revision SET revision=revision+1;
 RETURN NULL;
END $$;
DO $$
DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['schedule','schedule_entry','schedule_change','academic_group','student',
    'teacher_discipline','teacher_block','room','study_load','academic_term','time_slot'] LOOP
   IF t IN ('student','room','study_load','time_slot') THEN
     EXECUTE format('CREATE TRIGGER calendar_lock BEFORE INSERT OR UPDATE OR DELETE ON %I
                     FOR EACH STATEMENT EXECUTE FUNCTION lock_calendar()',t);
   END IF;
   EXECUTE format('CREATE TRIGGER zz_recheck AFTER INSERT OR UPDATE OR DELETE ON %I
                   FOR EACH STATEMENT EXECUTE FUNCTION recheck_calendar()',t);
 END LOOP;
END $$;

CREATE FUNCTION guard_calendar_grid() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,timetable AS $$
BEGIN
 IF TG_TABLE_NAME='academic_term' THEN
   IF EXISTS(SELECT FROM schedule WHERE term_id=OLD.term_id AND status='PUBLISHED')
   THEN RAISE EXCEPTION 'TERM_IN_USE'; END IF;
 ELSE
   IF EXISTS(SELECT FROM actual_lesson WHERE slot_id=OLD.slot_id)
   THEN RAISE EXCEPTION 'SLOT_IN_USE'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER protect_term BEFORE UPDATE ON academic_term FOR EACH ROW EXECUTE FUNCTION guard_calendar_grid();
CREATE TRIGGER protect_slot BEFORE UPDATE ON time_slot FOR EACH ROW EXECUTE FUNCTION guard_calendar_grid();

CREATE FUNCTION claim_job(token uuid) RETURNS SETOF generation_job LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,timetable AS $$
 UPDATE generation_job SET status='RUNNING',lease_id=token,lease_until=clock_timestamp()+interval '60 seconds'
 WHERE job_id=(SELECT job_id FROM generation_job
   WHERE (status='QUEUED' OR (status='RUNNING' AND lease_until<clock_timestamp()))
     AND NOT cancel_requested ORDER BY job_id FOR UPDATE SKIP LOCKED LIMIT 1)
 RETURNING *
$$;

CREATE FUNCTION finish_job(j bigint,token uuid,final_status text,payload jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,timetable AS $$
BEGIN
 IF final_status NOT IN ('COMPLETED','PARTIAL','TIMED_OUT','CANCELLED','FAILED')
 THEN RAISE EXCEPTION 'INVALID_FINAL_STATUS'; END IF;
 UPDATE generation_job SET status=final_status,result=payload,lease_id=NULL,lease_until=NULL,
    stale=input_revision<>(SELECT revision FROM calendar_revision),
    progress=CASE WHEN final_status='COMPLETED' THEN 100 ELSE progress END
 WHERE job_id=j AND status='RUNNING' AND lease_id=token AND lease_until>clock_timestamp()
 AND (NOT cancel_requested OR final_status='CANCELLED');
 IF NOT FOUND THEN RAISE EXCEPTION 'LEASE_LOST_OR_CANCELLED'; END IF;
 RETURN true;
END $$;
CREATE FUNCTION heartbeat_job(j bigint,token uuid,percent integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,timetable AS $$
DECLARE stop boolean;
BEGIN
 UPDATE generation_job SET progress=percent,lease_until=clock_timestamp()+interval '60 seconds'
 WHERE job_id=j AND status='RUNNING' AND lease_id=token AND lease_until>clock_timestamp()
 RETURNING cancel_requested INTO stop;
 IF NOT FOUND THEN RAISE EXCEPTION 'LEASE_LOST'; END IF;
 RETURN stop;
END $$;
