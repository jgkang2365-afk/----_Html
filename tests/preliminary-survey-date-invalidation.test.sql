-- Isolated Docker regression. No real business data, and all fixtures roll back.
BEGIN;
DO $$
DECLARE
 f record;
 target_id bigint;
 plan_id uuid;
 days date[];
 d date;
BEGIN
 FOR f IN SELECT * FROM (VALUES
  ('T_INV_H0485',DATE '2026-12-10',false),
  ('T_INV_H0454',DATE '2026-10-22',false),
  ('T_INV_MULTI',DATE '2026-12-10',true),
  ('T_INV_CLEAR',DATE '2026-12-10',false),
  ('T_INV_JOURNAL',DATE '2026-12-10',false),
  ('T_INV_STALE',DATE '2026-12-17',false),
  ('T_INV_SAME',DATE '2026-12-10',false),
  ('T_INV_ROLLBACK',DATE '2026-12-10',false),
  ('T_INV_LEGACY',DATE '2026-08-10',false)
 ) v(code,first_day,multi)
 LOOP
   INSERT INTO public.business_info(code,business_name) VALUES(f.code,'Synthetic date invalidation');
   INSERT INTO public.measurement_target_business(code,year,period,business_name,is_registered,measurement_date,measurement_end_date,daily_staff,measurer_id)
   VALUES(f.code,2026,'하반기','Synthetic date invalidation','실시',f.first_day::text,
     CASE WHEN f.multi THEN f.first_day+2 ELSE f.first_day END,
     CASE WHEN f.multi THEN jsonb_build_array(jsonb_build_object('date',f.first_day,'measurer_id',9102),
       jsonb_build_object('date',f.first_day+1,'measurer_id',9102),jsonb_build_object('date',f.first_day+2,'measurer_id',9102)) END,9102)
   RETURNING id INTO target_id;
   INSERT INTO public.preliminary_survey_v2_plans(measurement_target_business_id,recommended_date,responsible_user_id,
      participant_user_ids,participant_names,status,plan_origin,source_measurement_date,source_responsible_user_id,source_rule_type,survey_method)
   VALUES(target_id, f.first_day-6,9102,'[9102]','["Synthetic"]','recommended','automatic',f.first_day,9102,'existing','phone') RETURNING id INTO plan_id;
   days := CASE WHEN f.multi THEN ARRAY[f.first_day,f.first_day+1,f.first_day+2]
     WHEN f.code='T_INV_STALE' THEN ARRAY[DATE '2026-12-10',f.first_day]
     ELSE ARRAY[f.first_day] END;
   FOREACH d IN ARRAY days LOOP
     INSERT INTO public.preliminary_survey_v2_fixed_assignments(measurement_target_business_id,measurement_date,assignee_user_id,
       confirmed_by_user_id,confirmation_path,source_fingerprint,source_snapshot)
     VALUES(target_id,d,9102,9001,'planner_ui','synthetic','{}');
     INSERT INTO public.preliminary_survey_v2_measurement_assignments(plan_id,measurement_date,assignee_user_id,survey_code,assignment_reason,public_sample_code)
     VALUES(plan_id,d,9102,'B','synthetic','B');
   END LOOP;
 END LOOP;
 INSERT INTO public.measurement_journal(code,measurement_year,measurement_period,designated_office,business_name)
 VALUES('T_INV_JOURNAL',2026,'하반기','Synthetic','Synthetic date invalidation');
END
$$;

CREATE TEMP TABLE before_rows AS
 SELECT t.code, t.id target_id, p.id plan_id,to_jsonb(p) plan_snapshot,
   (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.measurement_date) FROM public.preliminary_survey_v2_fixed_assignments f WHERE f.measurement_target_business_id=t.id) fixed_snapshot,
   (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.measurement_date) FROM public.preliminary_survey_v2_measurement_assignments a WHERE a.plan_id=p.id) assignment_snapshot
 FROM public.measurement_target_business t JOIN public.preliminary_survey_v2_plans p ON p.measurement_target_business_id=t.id
 WHERE t.code LIKE 'T_INV_%';

-- Actual application role performs target updates; direct fixed writes remain denied.
SET LOCAL ROLE service_role;
UPDATE public.measurement_target_business SET measurement_date='2026-12-17',measurement_end_date=DATE '2026-12-17'
 WHERE code IN ('T_INV_H0485','T_INV_JOURNAL');
UPDATE public.measurement_target_business SET measurement_date='2026-10-27',measurement_end_date=DATE '2026-10-27'
 WHERE code='T_INV_H0454';
UPDATE public.measurement_target_business
 SET daily_staff='[{"date":"2026-12-10","measurer_id":9102},{"date":"2026-12-12","measurer_id":9102},{"date":"2026-12-17","measurer_id":9102}]',
     measurement_end_date=DATE '2026-12-17'
 WHERE code='T_INV_MULTI';
UPDATE public.measurement_target_business SET measurement_date=NULL,measurement_end_date=NULL,daily_staff=NULL
 WHERE code='T_INV_CLEAR';
UPDATE public.measurement_target_business SET measurement_date='2026-12-10',measurement_end_date=DATE '2026-12-10'
 WHERE code='T_INV_CLEAR';
UPDATE public.measurement_target_business SET notes='Unrelated edit' WHERE code='T_INV_SAME';
UPDATE public.measurement_target_business SET measurement_date='2026-08-11',measurement_end_date=DATE '2026-08-11'
 WHERE code='T_INV_LEGACY';
RESET ROLE;

DO $$
DECLARE b record; new_fixed jsonb; new_assignment jsonb; archive_count integer;
BEGIN
 FOR b IN SELECT * FROM before_rows LOOP
   SELECT jsonb_agg(to_jsonb(f) ORDER BY f.measurement_date) INTO new_fixed
    FROM public.preliminary_survey_v2_fixed_assignments f WHERE f.measurement_target_business_id=b.target_id;
   SELECT jsonb_agg(to_jsonb(a) ORDER BY a.measurement_date) INTO new_assignment
    FROM public.preliminary_survey_v2_measurement_assignments a WHERE a.plan_id=b.plan_id;
   SELECT count(*) INTO archive_count FROM preliminary_survey_internal.invalidated_measurement_assignments a WHERE a.target_id=b.target_id;
   ASSERT (SELECT to_jsonb(p) FROM public.preliminary_survey_v2_plans p WHERE p.id=b.plan_id)=b.plan_snapshot, b.code||': preliminary plan preserved';
   IF b.code IN ('T_INV_H0485','T_INV_H0454','T_INV_CLEAR') THEN
      ASSERT new_fixed IS NULL AND new_assignment IS NULL AND archive_count=2, b.code||': both old allocations invalidated';
   ELSIF b.code='T_INV_MULTI' THEN
      ASSERT new_fixed=(SELECT jsonb_agg(v ORDER BY v->>'measurement_date') FROM jsonb_array_elements(b.fixed_snapshot) v WHERE v->>'measurement_date'<>'2026-12-11');
      ASSERT new_assignment=(SELECT jsonb_agg(v ORDER BY v->>'measurement_date') FROM jsonb_array_elements(b.assignment_snapshot) v WHERE v->>'measurement_date'<>'2026-12-11');
      ASSERT archive_count=2;
   ELSE
      ASSERT new_fixed=b.fixed_snapshot AND new_assignment=b.assignment_snapshot AND archive_count=0,b.code||': protected/unrelated rows unchanged';
   END IF;
 END LOOP;
 -- Already stale data follows the same repair policy, without touching the current date.
 SELECT * INTO b FROM before_rows WHERE code='T_INV_STALE';
 ASSERT preliminary_survey_internal.invalidate_removed_measurement_dates(b.target_id,'existing_stale')=2;
 ASSERT preliminary_survey_internal.invalidate_removed_measurement_dates(b.target_id,'existing_stale')=0;
 ASSERT (SELECT count(*) FROM public.preliminary_survey_v2_fixed_assignments WHERE measurement_target_business_id=b.target_id)=1;
 ASSERT (SELECT count(*) FROM public.preliminary_survey_v2_measurement_assignments WHERE plan_id=b.plan_id)=1;
 ASSERT (SELECT count(*) FROM preliminary_survey_internal.invalidated_measurement_assignments WHERE target_id=b.target_id)=2;
 -- Simulate rollback of a date update and prove archival is atomic.
 SELECT * INTO b FROM before_rows WHERE code='T_INV_ROLLBACK';
 BEGIN
   UPDATE public.measurement_target_business SET measurement_date='2026-12-17',measurement_end_date=DATE '2026-12-17' WHERE id=b.target_id;
   RAISE EXCEPTION 'synthetic_rollback';
 EXCEPTION WHEN raise_exception THEN
   IF SQLERRM <> 'synthetic_rollback' THEN RAISE; END IF;
 END;
 ASSERT (SELECT measurement_date FROM public.measurement_target_business WHERE id=b.target_id)='2026-12-10';
 ASSERT (SELECT jsonb_agg(to_jsonb(f) ORDER BY f.measurement_date) FROM public.preliminary_survey_v2_fixed_assignments f WHERE f.measurement_target_business_id=b.target_id)=b.fixed_snapshot;
 ASSERT NOT EXISTS(SELECT 1 FROM preliminary_survey_internal.invalidated_measurement_assignments WHERE target_id=b.target_id);
 -- Authorization and exact archived snapshots.
 ASSERT NOT has_function_privilege('anon','public.preliminary_survey_v2_invalidated_assignees(uuid[])','execute');
 ASSERT NOT has_function_privilege('authenticated','public.preliminary_survey_v2_invalidated_assignees(uuid[])','execute');
 ASSERT has_function_privilege('service_role','public.preliminary_survey_v2_invalidated_assignees(uuid[])','execute');
 ASSERT NOT has_function_privilege('service_role','preliminary_survey_internal.invalidate_removed_measurement_dates(bigint,text)','execute');
 ASSERT NOT has_table_privilege('service_role','preliminary_survey_internal.invalidated_measurement_assignments','INSERT');
 SELECT * INTO b FROM before_rows WHERE code='T_INV_H0485';
 ASSERT (SELECT row_snapshot FROM preliminary_survey_internal.invalidated_measurement_assignments WHERE target_id=b.target_id AND record_type='fixed')=b.fixed_snapshot->0;
 ASSERT (SELECT row_snapshot FROM preliminary_survey_internal.invalidated_measurement_assignments WHERE target_id=b.target_id AND record_type='measurement')=b.assignment_snapshot->0;
END $$;

-- New confirmation after date movement and historical-hint retrieval under service role.
SET LOCAL ROLE service_role;
DO $$
DECLARE tid bigint; pid uuid; hints integer[];
BEGIN
 SELECT t.id,p.id INTO tid,pid FROM public.measurement_target_business t JOIN public.preliminary_survey_v2_plans p
 ON p.measurement_target_business_id=t.id WHERE t.code='T_INV_H0485';
 PERFORM public.confirm_preliminary_survey_v2_fixed_assignment(tid,DATE '2026-12-17',9102,9001,'planner_ui','synthetic-new','{}');
 ASSERT (SELECT count(*) FROM public.preliminary_survey_v2_fixed_assignments WHERE measurement_target_business_id=tid)=1;
 SELECT assignee_user_ids INTO hints FROM public.preliminary_survey_v2_invalidated_assignees(ARRAY[pid]);
 ASSERT hints=ARRAY[9102];
END $$;
RESET ROLE;
-- Once the plan has been replaced, old hints must not affect its new generation.
UPDATE public.preliminary_survey_v2_plans p SET updated_at=p.updated_at+interval '1 second'
 FROM before_rows b WHERE p.id=b.plan_id AND b.code='T_INV_H0485';
DO $$ BEGIN
 ASSERT NOT EXISTS(SELECT 1 FROM public.preliminary_survey_v2_invalidated_assignees(
  ARRAY[(SELECT plan_id FROM before_rows WHERE code='T_INV_H0485')]));
END $$;
ROLLBACK;
