SET LOCAL search_path=timetable,pg_catalog;

-- The original SQL entry point remains available to the migration fixtures.
-- The HTTP operation includes the reviewed snapshot and explicit decisions.
CREATE FUNCTION publish_reviewed(actor bigint, key_text text, ids bigint[], revisions bigint[], decisions jsonb, signature text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,timetable,pg_temp AS $$
DECLARE
 v bigint; previous operation_request%ROWTYPE; outcome jsonb; replaced bigint[];
BEGIN
 IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'READ_COMMITTED_REQUIRED'; END IF;
 PERFORM pg_advisory_xact_lock(134,16);
 IF NOT EXISTS(SELECT FROM user_account WHERE account_id=actor AND is_active AND role='DISPATCHER')
 THEN RAISE EXCEPTION 'DISPATCHER_REQUIRED'; END IF;
 IF coalesce(length(trim(key_text)),0)=0 OR coalesce(cardinality(ids),0)=0
    OR cardinality(ids) IS DISTINCT FROM cardinality(revisions)
 THEN RAISE EXCEPTION 'INVALID_BATCH'; END IF;

 SELECT * INTO previous FROM operation_request
 WHERE account_id=actor AND operation='publish_reviewed' AND request_key=key_text;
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
 IF EXISTS (SELECT FROM schedule_change c WHERE c.schedule_id=ANY(replaced)
    AND (SELECT count(*) FROM jsonb_array_elements(decisions) x
         WHERE (x->>'changeId')::bigint=c.change_id)<>1)
 THEN RAISE EXCEPTION 'UNRESOLVED_CHANGES'; END IF;
 IF EXISTS (SELECT FROM jsonb_to_recordset(decisions) d("changeId" bigint,action text,reason text,
    "draftId" bigint,"entryNo" integer,"originalDate" date)
    LEFT JOIN schedule_change c ON c.change_id=d."changeId" AND c.schedule_id=ANY(replaced)
    LEFT JOIN schedule old ON old.schedule_id=c.schedule_id
    LEFT JOIN expanded_entry e ON e.schedule_id=d."draftId" AND e.entry_no=d."entryNo"
      AND e.original_date=d."originalDate" AND e.group_id=old.group_id AND e.schedule_id=ANY(ids)
    WHERE c.change_id IS NULL OR (CASE d.action WHEN 'keep' THEN e.schedule_id IS NULL
      WHEN 'discard' THEN coalesce(length(trim(d.reason)),0)=0 ELSE true END))
 THEN RAISE EXCEPTION 'INVALID_DECISION'; END IF;
 INSERT INTO audit_event(actor_id,action,group_id,schedule_id,before_data,after_data)
 SELECT actor,'ARCHIVE',group_id,s.schedule_id,jsonb_build_object('revision',revision),
   jsonb_build_object('replacementId',d.schedule_id::text)
 FROM schedule s JOIN (SELECT group_id,schedule_id FROM schedule WHERE schedule_id=ANY(ids)) d USING(group_id)
 WHERE s.schedule_id=ANY(replaced);
 INSERT INTO audit_event(actor_id,action,group_id,schedule_id,before_data,after_data)
 SELECT actor,'DECISION_'||upper(x->>'action'),s.group_id,c.schedule_id,to_jsonb(c),x
 FROM jsonb_array_elements(decisions) x JOIN schedule_change c ON c.change_id=(x->>'changeId')::bigint
 JOIN schedule s USING(schedule_id);
 UPDATE schedule SET status='ARCHIVED',revision=revision+1 WHERE schedule_id=ANY(replaced);
 INSERT INTO schedule_load_snapshot
 SELECT s.schedule_id,l.load_id,l.discipline_id,l.lesson_type,l.pair_count,l.required_room_type
 FROM schedule s JOIN study_load l USING(group_id,term_id) WHERE s.schedule_id=ANY(ids);
 UPDATE schedule SET status='PUBLISHED',published_by=actor,revision=revision+1
 WHERE schedule_id=ANY(ids);
 -- Release archived reservations first. Install exceptions before expanding
 -- the remaining dates so transient base placements never reserve resources.
 DELETE FROM lesson_reservation r USING lesson_occurrence o
 WHERE r.occurrence_id=o.occurrence_id AND o.schedule_id=ANY(replaced);
 PERFORM set_config('app.actor_id',actor::text,true);
 INSERT INTO schedule_change(schedule_id,entry_no,lesson_date,new_date,new_slot_id,new_teacher_id,
   new_room_id,new_discipline_id,is_cancelled,reason)
 SELECT d."draftId",d."entryNo",d."originalDate",c.new_date,c.new_slot_id,c.new_teacher_id,
   c.new_room_id,c.new_discipline_id,c.is_cancelled,c.reason
 FROM jsonb_to_recordset(decisions) d("changeId" bigint,action text,"draftId" bigint,"entryNo" integer,"originalDate" date)
 JOIN schedule_change c ON c.change_id=d."changeId" WHERE d.action='keep';
 FOREACH v IN ARRAY ids LOOP
   PERFORM materialize_lessons(v);
 END LOOP;
 IF EXISTS(SELECT FROM load_balance WHERE schedule_id=ANY(ids) AND (missing>0 OR excess>0))
 THEN RAISE EXCEPTION 'PLAN_MISMATCH'; END IF;
 -- A replacement must preserve the multiset of effective lessons that
 -- already started, including any previously applied substitutions.
 IF EXISTS (
   WITH history AS (
     SELECT s.status,s.group_id,o.lesson_date,o.slot_id,o.teacher_id,o.room_id,o.discipline_id,o.lesson_type
     FROM lesson_occurrence o JOIN schedule s USING(schedule_id) JOIN time_slot t USING(slot_id)
     WHERE (o.schedule_id=ANY(replaced) OR (o.schedule_id=ANY(ids) AND EXISTS(
       SELECT FROM schedule prior WHERE prior.schedule_id=ANY(replaced) AND prior.group_id=s.group_id)))
       AND NOT o.is_cancelled AND o.lesson_date+t.start_time<=(statement_timestamp() AT TIME ZONE 'Europe/Minsk')
   ) SELECT FROM history GROUP BY group_id,lesson_date,slot_id,teacher_id,room_id,discipline_id,lesson_type
     HAVING count(*) FILTER(WHERE status='ARCHIVED')<>count(*) FILTER(WHERE status='PUBLISHED')
 ) THEN RAISE EXCEPTION 'HISTORY_CHANGED'; END IF;
 PERFORM reserve_lessons(ids || coalesce(replaced,ARRAY[]::bigint[]));
 INSERT INTO audit_event(actor_id,action,group_id,schedule_id,after_data)
 SELECT actor,'PUBLISH',group_id,schedule_id,jsonb_build_object('revision',revision)
 FROM schedule WHERE schedule_id=ANY(ids);
 outcome:=jsonb_build_object('published',ids::text[],'archived',coalesce(replaced,ARRAY[]::bigint[])::text[]);
 INSERT INTO operation_request(account_id,operation,request_key,fingerprint,result)
 VALUES(actor,'publish_reviewed',key_text,signature,outcome);
 RETURN outcome;
END $$;
GRANT EXECUTE ON FUNCTION publish_reviewed(bigint,text,bigint[],bigint[],jsonb,text) TO timetable_api;
