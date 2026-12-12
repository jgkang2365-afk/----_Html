-- Invalidate planned-day reservations at the source, preserving historical records.
CREATE SCHEMA IF NOT EXISTS preliminary_survey_internal;
REVOKE ALL ON SCHEMA preliminary_survey_internal FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE preliminary_survey_internal.invalidated_measurement_assignments (
  record_type text NOT NULL CHECK (record_type IN ('fixed','measurement')),
  source_row_id uuid NOT NULL,
  target_id bigint NOT NULL,
  plan_id uuid,
  plan_version timestamptz,
  measurement_date date NOT NULL,
  assignee_user_id integer NOT NULL,
  row_snapshot jsonb NOT NULL,
  current_dates date[] NOT NULL,
  reason text NOT NULL CHECK (reason IN ('schedule_changed','existing_stale')),
  invalidated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (record_type, source_row_id)
);
ALTER TABLE preliminary_survey_internal.invalidated_measurement_assignments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE preliminary_survey_internal.invalidated_measurement_assignments FROM PUBLIC, anon, authenticated, service_role;
CREATE INDEX invalidated_measurement_plan_version_idx
 ON preliminary_survey_internal.invalidated_measurement_assignments(plan_id,plan_version)
 WHERE record_type='measurement';

CREATE FUNCTION preliminary_survey_internal.invalidate_removed_measurement_dates(p_target_id bigint,p_reason text)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE
  target public.measurement_target_business;
  current_dates date[];
  removed_count integer := 0;
  affected integer;
BEGIN
  SELECT * INTO target FROM public.measurement_target_business WHERE id=p_target_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT ARRAY(SELECT DISTINCT d FROM unnest(public.preliminary_survey_v2_actual_measurement_dates(target)) d
    WHERE d IS NOT NULL ORDER BY d) INTO current_dates;
  IF public.is_preliminary_survey_v2_true_confirmed(target.id)
    OR EXISTS(SELECT 1 FROM unnest(current_dates) d WHERE d < DATE '2026-09-01')
    OR EXISTS (
      SELECT 1 FROM public.preliminary_survey_v2_plans p
      WHERE p.measurement_target_business_id=target.id AND
        (EXISTS(SELECT 1 FROM public.preliminary_survey_v2_legacy_reconciliation r WHERE r.applied_plan_id=p.id)
         OR EXISTS(SELECT 1 FROM public.preliminary_survey_v2_history_recovery_audit h WHERE h.created_plan_id=p.id))
    ) THEN RETURN 0; END IF;

  WITH removed AS (
    DELETE FROM public.preliminary_survey_v2_fixed_assignments f
    WHERE f.measurement_target_business_id=target.id
      AND f.measurement_date >= DATE '2026-09-01'
      AND NOT(f.measurement_date=ANY(current_dates))
    RETURNING f.*
  )
  INSERT INTO preliminary_survey_internal.invalidated_measurement_assignments(
    record_type,source_row_id,target_id,measurement_date,assignee_user_id,row_snapshot,current_dates,reason)
  SELECT 'fixed',r.id,target.id,r.measurement_date,r.assignee_user_id,to_jsonb(r),current_dates,p_reason
  FROM removed r;
  GET DIAGNOSTICS affected=ROW_COUNT;
  removed_count:=removed_count+affected;

  WITH removed AS (
    DELETE FROM public.preliminary_survey_v2_measurement_assignments a
    USING public.preliminary_survey_v2_plans p
    WHERE a.plan_id=p.id AND p.measurement_target_business_id=target.id
      AND a.measurement_date >= DATE '2026-09-01'
      AND NOT(a.measurement_date=ANY(current_dates))
      AND NOT EXISTS(SELECT 1 FROM public.preliminary_survey_v2_legacy_reconciliation r WHERE r.applied_assignment_id=a.id)
    RETURNING a.*
  )
  INSERT INTO preliminary_survey_internal.invalidated_measurement_assignments(
    record_type,source_row_id,target_id,plan_id,plan_version,measurement_date,assignee_user_id,row_snapshot,current_dates,reason)
  SELECT 'measurement',r.id,target.id,r.plan_id,p.updated_at,r.measurement_date,r.assignee_user_id,
    to_jsonb(r),current_dates,p_reason
  FROM removed r JOIN public.preliminary_survey_v2_plans p ON p.id=r.plan_id;
  GET DIAGNOSTICS affected=ROW_COUNT;
  RETURN removed_count+affected;
END
$$;
REVOKE ALL ON FUNCTION preliminary_survey_internal.invalidate_removed_measurement_dates(bigint,text)
 FROM PUBLIC,anon,authenticated,service_role;

-- This internal trigger only acts as part of the authorized target schedule update.
-- The API service_role has no direct write grants on the fixed-assignment table.
CREATE FUNCTION preliminary_survey_internal.on_measurement_dates_changed()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE old_dates date[]; new_dates date[];
BEGIN
  SELECT ARRAY(SELECT DISTINCT d FROM unnest(public.preliminary_survey_v2_actual_measurement_dates(OLD)) d
    WHERE d IS NOT NULL ORDER BY d) INTO old_dates;
  SELECT ARRAY(SELECT DISTINCT d FROM unnest(public.preliminary_survey_v2_actual_measurement_dates(NEW)) d
    WHERE d IS NOT NULL ORDER BY d) INTO new_dates;
  IF old_dates IS DISTINCT FROM new_dates
     AND NOT EXISTS(SELECT 1 FROM unnest(old_dates) d WHERE d < DATE '2026-09-01') THEN
    PERFORM preliminary_survey_internal.invalidate_removed_measurement_dates(NEW.id,'schedule_changed');
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION preliminary_survey_internal.on_measurement_dates_changed()
 FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER trg_invalidate_removed_measurement_dates
 AFTER UPDATE OF measurement_date,daily_staff ON public.measurement_target_business
 FOR EACH ROW WHEN(OLD.measurement_date IS DISTINCT FROM NEW.measurement_date OR OLD.daily_staff IS DISTINCT FROM NEW.daily_staff)
 EXECUTE FUNCTION preliminary_survey_internal.on_measurement_dates_changed();

-- Same-plan-version historical hint only; never a live allocation.
GRANT USAGE ON SCHEMA preliminary_survey_internal TO service_role;
GRANT SELECT(record_type,plan_id,plan_version,assignee_user_id)
 ON preliminary_survey_internal.invalidated_measurement_assignments TO service_role;
CREATE FUNCTION public.preliminary_survey_v2_invalidated_assignees(p_plan_ids uuid[])
RETURNS TABLE(plan_id uuid,assignee_user_ids integer[])
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT p.id,array_agg(DISTINCT a.assignee_user_id ORDER BY a.assignee_user_id)
  FROM public.preliminary_survey_v2_plans p
  JOIN preliminary_survey_internal.invalidated_measurement_assignments a
    ON a.plan_id=p.id AND a.plan_version=p.updated_at AND a.record_type='measurement'
  WHERE p.id=ANY(p_plan_ids)
  GROUP BY p.id;
$$;
REVOKE ALL ON FUNCTION public.preliminary_survey_v2_invalidated_assignees(uuid[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.preliminary_survey_v2_invalidated_assignees(uuid[]) TO service_role;

-- Reconcile already orphaned post-September rows with the same guard and archive.
DO $$
DECLARE target_id bigint;
BEGIN
  FOR target_id IN SELECT DISTINCT t.id FROM public.measurement_target_business t
    WHERE EXISTS(
      SELECT 1 FROM public.preliminary_survey_v2_fixed_assignments f
      WHERE f.measurement_target_business_id=t.id AND f.measurement_date>=DATE '2026-09-01'
       AND NOT EXISTS(SELECT 1 FROM unnest(public.preliminary_survey_v2_actual_measurement_dates(t)) d WHERE d=f.measurement_date)
    ) OR EXISTS(
      SELECT 1 FROM public.preliminary_survey_v2_measurement_assignments a
      JOIN public.preliminary_survey_v2_plans p ON p.id=a.plan_id
      WHERE p.measurement_target_business_id=t.id AND a.measurement_date>=DATE '2026-09-01'
       AND NOT EXISTS(SELECT 1 FROM unnest(public.preliminary_survey_v2_actual_measurement_dates(t)) d WHERE d=a.measurement_date)
    ) ORDER BY t.id
  LOOP
    PERFORM preliminary_survey_internal.invalidate_removed_measurement_dates(target_id,'existing_stale');
  END LOOP;
END
$$;
NOTIFY pgrst,'reload schema';
