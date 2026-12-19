SET LOCAL search_path=timetable,pg_catalog;

CREATE UNIQUE INDEX generation_request ON generation_job(author_id,(parameters->>'key'))
  WHERE parameters ? 'key';

-- A queued job has no lease to acknowledge cancellation.
CREATE FUNCTION cancel_waiting() RETURNS trigger LANGUAGE plpgsql
SET search_path=pg_catalog,timetable,pg_temp AS $$
BEGIN
 IF NEW.cancel_requested AND (OLD.status='QUEUED' OR
     (OLD.status='RUNNING' AND OLD.lease_until<=clock_timestamp())) THEN
   NEW.status:='CANCELLED';
   NEW.lease_id:=NULL;
   NEW.lease_until:=NULL;
   NEW.result:=jsonb_build_object('assigned',0,'draftIds','[]'::jsonb,'resolution','discard');
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER cancel_waiting_job BEFORE UPDATE OF cancel_requested ON generation_job
FOR EACH ROW EXECUTE FUNCTION cancel_waiting();

CREATE FUNCTION generation_progress(j bigint,token uuid,percent integer,summary jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,timetable,pg_temp AS $$
DECLARE stop boolean;
BEGIN
 stop:=heartbeat_job(j,token,percent);
 UPDATE generation_job SET result=summary WHERE job_id=j;
 RETURN stop;
END $$;

-- Snapshot freshness is measured before inserting drafts, which themselves
-- increment calendar_revision. finish_job still fences an expired lease.
CREATE FUNCTION complete_generation(j bigint,token uuid,final_status text,payload jsonb,base bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,timetable,pg_temp AS $$
BEGIN
 PERFORM finish_job(j,token,final_status,payload);
 UPDATE generation_job SET stale=input_revision<>base,progress=100 WHERE job_id=j;
END $$;

CREATE FUNCTION resolve_generation(j bigint,actor bigint,decision text,ids jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,timetable,pg_temp AS $$
BEGIN
 IF decision NOT IN ('save','discard') THEN RAISE EXCEPTION 'INVALID_DECISION'; END IF;
 UPDATE generation_job SET result=(result-'pending') ||
   jsonb_build_object('resolution',decision,'draftIds',ids)
 WHERE job_id=j AND author_id=actor AND status='CANCELLED' AND result ? 'pending';
 IF NOT FOUND THEN RAISE EXCEPTION 'NOT_PENDING'; END IF;
END $$;

-- A cancelled job whose worker disappeared must not remain RUNNING forever.
CREATE FUNCTION reap_cancelled() RETURNS void LANGUAGE sql SECURITY DEFINER
SET search_path=pg_catalog,timetable,pg_temp AS $$
 UPDATE generation_job SET cancel_requested=true
 WHERE cancel_requested AND status='RUNNING' AND lease_until<=clock_timestamp()
$$;

GRANT EXECUTE ON FUNCTION generation_progress(bigint,uuid,integer,jsonb),
 complete_generation(bigint,uuid,text,jsonb,bigint),reap_cancelled() TO timetable_worker;
GRANT EXECUTE ON FUNCTION resolve_generation(bigint,bigint,text,jsonb) TO timetable_api;
