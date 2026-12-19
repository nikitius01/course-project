SET LOCAL search_path = timetable, pg_catalog;

-- Use the same transaction lock as profile/calendar changes. Concurrent
-- deactivations must see the administrator left by the preceding transaction.
CREATE TRIGGER account_calendar_lock BEFORE INSERT OR UPDATE OR DELETE ON user_account
FOR EACH STATEMENT EXECUTE FUNCTION lock_calendar();
CREATE TRIGGER profile_calendar_lock BEFORE UPDATE OR DELETE ON teacher
FOR EACH STATEMENT EXECUTE FUNCTION lock_calendar();
CREATE TRIGGER profile_calendar_lock BEFORE UPDATE OR DELETE ON administrator
FOR EACH STATEMENT EXECUTE FUNCTION lock_calendar();

CREATE FUNCTION protect_last_admin() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, timetable, pg_temp AS $$
BEGIN
 IF OLD.is_active AND OLD.role='ADMIN'
    AND (TG_OP='DELETE' OR NOT NEW.is_active OR NEW.role<>'ADMIN')
    AND NOT EXISTS(SELECT FROM user_account
                   WHERE role='ADMIN' AND is_active AND account_id<>OLD.account_id)
 THEN RAISE EXCEPTION 'LAST_ADMIN_REQUIRED'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER last_admin_row BEFORE UPDATE OR DELETE ON user_account
FOR EACH ROW EXECUTE FUNCTION protect_last_admin();

-- Account validation must also hold when its referenced profile is removed
-- or moved to another person. Deactivate the account before removing a profile.
CREATE FUNCTION protect_active_profile() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, timetable, pg_temp AS $$
BEGIN
 IF (TG_OP='DELETE' OR OLD.person_id IS DISTINCT FROM NEW.person_id)
    AND EXISTS(SELECT FROM user_account WHERE person_id=OLD.person_id
               AND is_active AND role=TG_ARGV[0]::user_role)
 THEN RAISE EXCEPTION 'ACCOUNT_PROFILE_REQUIRED'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER active_profile_row BEFORE UPDATE OR DELETE ON student
FOR EACH ROW EXECUTE FUNCTION protect_active_profile('STUDENT');
CREATE TRIGGER active_profile_row BEFORE UPDATE OR DELETE ON teacher
FOR EACH ROW EXECUTE FUNCTION protect_active_profile('TEACHER');
CREATE TRIGGER active_profile_row BEFORE UPDATE OR DELETE ON administrator
FOR EACH ROW EXECUTE FUNCTION protect_active_profile('ADMIN');
