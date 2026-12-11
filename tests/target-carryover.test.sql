-- Run with psql -v ON_ERROR_STOP=1 on the isolated synthetic stack.
BEGIN;

CREATE FUNCTION pg_temp.raise_carryover_fixture_error()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.code = 'T_CARRY_FAIL' AND NEW.carried_from_target_id IS NOT NULL THEN
    RAISE EXCEPTION 'Synthetic destination save failure';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER raise_carryover_fixture_error BEFORE INSERT ON public.measurement_target_business
  FOR EACH ROW EXECUTE FUNCTION pg_temp.raise_carryover_fixture_error();

DO $$
DECLARE
  today date := (now() AT TIME ZONE 'Asia/Seoul')::date;
  src_year integer := extract(year FROM today);
  src_period text := CASE WHEN extract(month FROM today) < 7 THEN '상반기' ELSE '하반기' END;
  dest_year integer := src_year + CASE WHEN src_period = '하반기' THEN 1 ELSE 0 END;
  dest_period text := CASE WHEN src_period = '하반기' THEN '상반기' ELSE '하반기' END;
  targets jsonb;
  safe_id bigint;
  dest_id bigint;
  reservation_id uuid;
  output jsonb;
  row public.measurement_target_business;
BEGIN
  ASSERT NOT has_function_privilege('anon','public.carry_measurement_targets(jsonb,integer,text,boolean)','execute');
  ASSERT NOT has_function_privilege('authenticated','public.carry_measurement_targets(jsonb,integer,text,boolean)','execute');
  ASSERT has_function_privilege('service_role','public.carry_measurement_targets(jsonb,integer,text,boolean)','execute');

  INSERT INTO public.business_info(code,business_name)
  VALUES ('T_CARRY_OK','이월 합성 등록'), ('T_CARRY_JOURNAL','일지 합성 등록'),
         ('T_CARRY_DUP','중복 합성 등록'), ('T_CARRY_FAIL','실패 합성 등록'),
         ('T_CARRY_DATE','일정 합성 등록'), ('T_CARRY_STOP','종료 합성 등록'),
         ('T_CARRY_ACTIVE','자동화 작업 합성 등록'), ('T_CARRY_EFFECT','신청 이력 합성 등록');
  INSERT INTO public.measurement_target_business
    (code, year, period, business_name, is_registered, measurer_id, plan_manager,
     future_measurement_period, future_measurement_date, manager_name, manager_mobile, address)
  SELECT code, src_year, src_period, business_name,
    CASE WHEN code = 'T_CARRY_STOP' THEN '거래종료' ELSE '미실시' END,
    9001, '합성 계획담당', 24, today + 30, '합성 업무담당', '01024135791', '합성 소재지'
  FROM public.business_info WHERE code IN
    ('T_CARRY_OK','T_CARRY_JOURNAL','T_CARRY_DUP','T_CARRY_FAIL','T_CARRY_DATE','T_CARRY_STOP','T_CARRY_ACTIVE','T_CARRY_EFFECT');
  UPDATE public.measurement_target_business SET measurement_date = (today + 14)::text WHERE code = 'T_CARRY_DATE';
  UPDATE public.measurement_target_business SET document_generation_enabled = true,
    preliminary_survey_rule_type = 'general_new', requires_field_preliminary_survey = true,
    previous_measurement_date = today - 180, previous_measurement_period = '상반기'
    WHERE code = 'T_CARRY_OK';
  UPDATE public.measurement_target_business SET is_registered = '미실시', management_status = 'transaction_ended'
    WHERE code = 'T_CARRY_STOP';
  INSERT INTO public.measurement_target_business(code,year,period,business_name,is_registered,notes)
    VALUES ('T_CARRY_DUP',dest_year,dest_period,'기존 목적 행','미실시','중복 원본 보존');
  INSERT INTO public.measurement_journal(code,measurement_year,measurement_period,designated_office,business_name)
    VALUES ('T_CARRY_JOURNAL',src_year,src_period,'합성','현재 반기 일지'),
           ('T_CARRY_OK',src_year - 1,src_period,'합성','과거 반기 일지');
  INSERT INTO public.preliminary_survey(code,year,period,business_name,measurement_date,sequence_number)
    VALUES ('T_CARRY_OK',src_year,src_period,'보존된 예비조사',today - 4,990921);

  SELECT id INTO STRICT safe_id FROM public.measurement_target_business WHERE code = 'T_CARRY_OK';
  INSERT INTO public.automation_jobs(job_type,idempotency_key,request_payload,available_at)
    VALUES ('NATIONAL_SUPPORT','T_CARRY_OK:reservation',
      jsonb_build_object('schedule','d2','target_id',safe_id,'code','T_CARRY_OK','year',src_year,'period',src_period),
      now() + interval '1 day') RETURNING id INTO reservation_id;

  INSERT INTO public.automation_jobs(job_type,idempotency_key,target_key,request_payload,status,effect_started_at)
    SELECT 'NATIONAL_SUPPORT', t.code || ':direct', 'national-support:' || t.id,
      jsonb_build_object('intent','direct','target_id',t.id,'code',t.code,'year',t.year,'period',t.period),
      CASE WHEN t.code = 'T_CARRY_ACTIVE' THEN 'PENDING' ELSE 'CONFIRM_REQUIRED' END,
      CASE WHEN t.code = 'T_CARRY_EFFECT' THEN now() END
    FROM public.measurement_target_business t WHERE t.code IN ('T_CARRY_ACTIVE','T_CARRY_EFFECT');

  SELECT jsonb_agg(jsonb_build_object('id',t.id,'code',t.code,'year',t.year,'period',t.period))
    INTO targets FROM public.measurement_target_business t
    WHERE t.year = src_year AND t.period = src_period AND t.code IN
      ('T_CARRY_OK','T_CARRY_JOURNAL','T_CARRY_DUP','T_CARRY_FAIL','T_CARRY_DATE','T_CARRY_STOP','T_CARRY_ACTIVE','T_CARRY_EFFECT');

  SELECT jsonb_agg(r) INTO output FROM public.carry_measurement_targets(targets,dest_year,dest_period,false) r;
  ASSERT jsonb_array_length(output) = 8, 'All rows receive a preview';
  ASSERT (SELECT count(*) FROM jsonb_array_elements(output) v WHERE v->>'result' = 'eligible') = 2, 'Preview eligibility';
  ASSERT NOT EXISTS (SELECT 1 FROM public.measurement_target_business WHERE carried_from_target_id = safe_id), 'Preview is read-only';

  SELECT jsonb_agg(r) INTO output FROM public.carry_measurement_targets(targets,dest_year,dest_period,true) r;
  ASSERT (SELECT count(*) FROM jsonb_array_elements(output) v WHERE v->>'result' = 'carried') = 1;
  ASSERT (SELECT count(*) FROM jsonb_array_elements(output) v WHERE v->>'result' = 'excluded') = 6;
  ASSERT EXISTS (SELECT 1 FROM jsonb_array_elements(output) v WHERE v->>'reason' LIKE '진행 중인 자동화%');
  ASSERT (SELECT count(*) FROM jsonb_array_elements(output) v WHERE v->>'reason' LIKE '진행 중인 자동화%') = 2;
  ASSERT (SELECT count(*) FROM jsonb_array_elements(output) v WHERE v->>'result' = 'failed') = 1;
  ASSERT (SELECT count(*) FROM public.measurement_target_business WHERE code = 'T_CARRY_FAIL' AND is_registered = '미실시') = 1,
    'Failure leaves the source and destination consistent';
  ASSERT (SELECT notes FROM public.measurement_target_business WHERE code = 'T_CARRY_DUP' AND year = dest_year AND period = dest_period) = '중복 원본 보존';

  SELECT * INTO STRICT row FROM public.measurement_target_business WHERE id = safe_id;
  ASSERT row.is_registered = '이월' AND row.carried_to_year = dest_year AND row.carried_to_period = dest_period;
  ASSERT row.future_measurement_date IS NOT NULL, 'Original forecast is retained';
  ASSERT NOT row.document_generation_enabled, 'New document execution is disabled for the historic source';
  ASSERT NOT public.national_support_d2_target_is_eligible(row), 'Original cannot reserve a D-2 lookup';
  ASSERT (SELECT status FROM public.automation_jobs WHERE id = reservation_id) = 'CANCELLED', 'Existing unstarted reservation is cancelled';
  ASSERT EXISTS (SELECT 1 FROM public.preliminary_survey WHERE code = 'T_CARRY_OK' AND business_name = '보존된 예비조사');
  ASSERT EXISTS (SELECT 1 FROM public.measurement_journal WHERE code = 'T_CARRY_OK' AND measurement_year = src_year - 1);

  SELECT * INTO STRICT row FROM public.measurement_target_business WHERE carried_from_target_id = safe_id;
  dest_id := row.id;
  ASSERT row.year = dest_year AND row.period = dest_period AND row.is_registered = '미실시';
  ASSERT row.future_measurement_period = 24 AND row.plan_manager = '합성 계획담당' AND row.measurer_id = 9001;
  ASSERT row.preliminary_survey_rule_type = 'general_new' AND row.requires_field_preliminary_survey;
  ASSERT row.previous_measurement_date = today - 180 AND row.previous_measurement_period = '상반기';
  ASSERT row.manager_name = '합성 업무담당' AND row.manager_mobile = '01024135791' AND row.address = '합성 소재지';
  ASSERT row.measurement_date IS NULL AND row.future_measurement_date IS NULL AND row.link_measurer_id IS NULL
    AND row.collaborators IS NULL AND coalesce(row.daily_staff,'[]') = '[]'
    AND row.national_support_status IS NULL;
  ASSERT public.national_support_d2_target_is_eligible(row), 'Destination supports normal D-2 lifecycle';
  ASSERT NOT EXISTS (
    SELECT 1 FROM public.write_generated_measurement_target_plans(jsonb_build_array(
      jsonb_build_object('code','T_CARRY_OK','year',src_year,'period',src_period,
        'business_name','생성으로 변경하면 안됨','is_registered','미실시'),
      jsonb_build_object('code','T_CARRY_OK','year',dest_year,'period',dest_period,
        'business_name','생성으로 변경하면 안됨','is_registered','미실시')
    ))
  ), 'Plan regeneration never overwrites either side of carryover';
  UPDATE public.measurement_target_business SET measurement_date = (today + 10)::text WHERE id = dest_id;
  ASSERT EXISTS (SELECT 1 FROM public.automation_jobs j
    WHERE j.request_payload->>'target_id' = dest_id::text AND j.status = 'PENDING');

  targets := jsonb_build_array(jsonb_build_object('id',safe_id,'code','T_CARRY_OK','year',src_year,'period',src_period));
  ASSERT (SELECT result FROM public.carry_measurement_targets(targets,dest_year,dest_period,false)) = 'excluded';
  ASSERT (SELECT result FROM public.carry_measurement_targets(targets,dest_year,dest_period,true)) = 'carried';
  ASSERT (SELECT count(*) FROM public.measurement_target_business WHERE carried_from_target_id = safe_id) = 1, 'Identical retry is idempotent';

  BEGIN
    INSERT INTO public.measurement_journal(code,measurement_year,measurement_period,designated_office,business_name)
      VALUES ('T_CARRY_OK',src_year,src_period,'합성','차단되어야 하는 일지');
    RAISE EXCEPTION 'Journal was registered on a carried source';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.measurement_target_business SET is_registered = '미실시' WHERE id = safe_id;
    RAISE EXCEPTION 'Source was reopened';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$$;

DO $$
DECLARE
  today date := (now() AT TIME ZONE 'Asia/Seoul')::date;
  current_year integer := extract(year FROM today);
  future_year integer := current_year + 1;
  current_half text := CASE WHEN extract(month FROM today) <= 6 THEN '상반기' ELSE '하반기' END;
  sample record;
  source_id bigint;
  destination_id bigint;
  other_source text;
  other_destination text;
  input jsonb;
  exclusion text;
  check_name text;
  destination public.measurement_target_business;
BEGIN
  BEGIN
    PERFORM public.carry_measurement_targets('[]', current_year, current_half || '(수시)', false);
    RAISE EXCEPTION 'The current half must be rejected for both variants';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.carry_measurement_targets('[]', current_year - 1, '하반기(수시)', false);
    RAISE EXCEPTION 'Past ad hoc destination was accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  FOR sample IN
    SELECT 'T_PHASE_' || row_number() OVER () AS code, src.period AS source_period, dest.period AS dest_period,
      future_year + CASE WHEN left(src.period, 3) = '하반기' THEN 1 ELSE 0 END AS dest_year
    FROM unnest(ARRAY['상반기','상반기(수시)','하반기','하반기(수시)']) src(period)
    CROSS JOIN unnest(ARRAY['상반기','상반기(수시)','하반기','하반기(수시)']) dest(period)
    WHERE left(src.period, 3) <> left(dest.period, 3)
  LOOP
    other_source := CASE WHEN sample.source_period LIKE '%(수시)' THEN left(sample.source_period, 3)
      ELSE sample.source_period || '(수시)' END;
    other_destination := CASE WHEN sample.dest_period LIKE '%(수시)' THEN left(sample.dest_period, 3)
      ELSE sample.dest_period || '(수시)' END;
    INSERT INTO public.business_info(code,business_name) VALUES (sample.code,'정기 수시 이월 합성');
    INSERT INTO public.measurement_target_business(code,year,period,business_name,is_registered,national_support_status,sync_status)
      VALUES (sample.code,future_year,sample.source_period,'이월 원본','미실시',
        CASE WHEN sample.source_period LIKE '%(수시)' THEN '비대상' END,
        CASE WHEN sample.source_period LIKE '%(수시)' THEN '성공' ELSE '대기' END)
      RETURNING id INTO source_id;
    INSERT INTO public.measurement_target_business(code,year,period,business_name,is_registered,notes)
      VALUES (sample.code,future_year,other_source,'다른 원본 주기','미실시',NULL),
             (sample.code,sample.dest_year,other_destination,'다른 목적 주기','미실시','기존 목적 보존');
    INSERT INTO public.measurement_journal(code,measurement_year,measurement_period,designated_office,business_name)
      VALUES (sample.code,future_year,other_source,'합성','다른 원본 주기 일지'),
             (sample.code,sample.dest_year,other_destination,'합성','다른 목적 주기 일지');
    input := jsonb_build_array(jsonb_build_object('id',source_id,'code',sample.code,
      'year',future_year,'period',sample.source_period));

    ASSERT (SELECT result FROM public.carry_measurement_targets(input,future_year,other_source,false)) = 'excluded';
    BEGIN
      UPDATE public.measurement_target_business SET is_registered = '이월',
        carried_to_year = future_year, carried_to_period = other_source WHERE id = source_id;
      RAISE EXCEPTION 'Same half with a different suffix passed the DB constraint';
    EXCEPTION WHEN check_violation THEN
      GET STACKED DIAGNOSTICS check_name = CONSTRAINT_NAME;
      ASSERT check_name = 'measurement_target_carryover_state_check';
    END;

    SELECT reason INTO exclusion FROM public.carry_measurement_targets(input,sample.dest_year,other_destination,false);
    ASSERT exclusion LIKE '목적 주기에 동일 사업장%', 'Exact destination conflict is excluded';
    ASSERT (SELECT result FROM public.carry_measurement_targets(input,sample.dest_year,sample.dest_period,false)) = 'eligible',
      'A journal and a target in the other variant cannot block this migration';
    ASSERT (SELECT result FROM public.carry_measurement_targets(input,sample.dest_year,sample.dest_period,true)) = 'carried';
    ASSERT (SELECT result FROM public.carry_measurement_targets(input,sample.dest_year,sample.dest_period,true)) = 'carried';
    ASSERT (SELECT result FROM public.carry_measurement_targets(input,sample.dest_year,other_destination,true)) = 'excluded',
      'A replay with a different suffix cannot redirect an archived source';
    ASSERT (SELECT carried_to_period FROM public.measurement_target_business WHERE id = source_id) = sample.dest_period;
    ASSERT (SELECT notes FROM public.measurement_target_business
      WHERE code = sample.code AND year = sample.dest_year AND period = other_destination) = '기존 목적 보존';
    SELECT * INTO STRICT destination FROM public.measurement_target_business WHERE carried_from_target_id = source_id;
    destination_id := destination.id;
    ASSERT destination.period = sample.dest_period AND destination.is_registered = '미실시';
    IF sample.dest_period LIKE '%(수시)' THEN
      ASSERT destination.national_support_status = '비대상' AND destination.sync_status = '성공';
      ASSERT NOT public.national_support_has_application_history(destination), 'Ad hoc registration records no external application';
      ASSERT NOT public.national_support_d2_target_is_eligible(destination);
      UPDATE public.measurement_target_business SET measurement_date = (today + 10)::text WHERE id = destination_id;
      ASSERT NOT EXISTS (SELECT 1 FROM public.automation_jobs WHERE request_payload->>'target_id' = destination_id::text),
        'An ad hoc destination never reserves an automatic job, even with a scheduled date';
    ELSE
      ASSERT destination.national_support_status IS NULL AND public.national_support_d2_target_is_eligible(destination);
    END IF;

    BEGIN
      INSERT INTO public.measurement_journal(code,measurement_year,measurement_period,designated_office,business_name)
        VALUES (sample.code,future_year,sample.source_period,'합성','이월 원본 일지 차단');
      RAISE EXCEPTION 'Exact carried source accepted a journal';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;

  INSERT INTO public.business_info(code,business_name)
    VALUES ('T_ADHOC_JNL','수시 일지'), ('T_ADHOC_DATE','수시 일정'),
           ('T_ADHOC_PRELIM','수시 예비조사'), ('T_ADHOC_JOB','수시 진행 작업');
  INSERT INTO public.measurement_target_business(code,year,period,business_name,is_registered)
    SELECT code,future_year,'상반기(수시)',business_name,'미실시'
    FROM public.business_info WHERE code IN ('T_ADHOC_JNL','T_ADHOC_DATE','T_ADHOC_PRELIM','T_ADHOC_JOB');
  INSERT INTO public.measurement_journal(code,measurement_year,measurement_period,designated_office,business_name)
    VALUES ('T_ADHOC_JNL',future_year,'상반기(수시)','합성','수시 원본 일지');
  UPDATE public.measurement_target_business SET measurement_date = (today + 10)::text WHERE code = 'T_ADHOC_DATE';
  INSERT INTO public.preliminary_survey(code,year,period,business_name,measurement_date,sequence_number)
    VALUES ('T_ADHOC_PRELIM',future_year,'상반기(수시)','수시 원본 예비조사',today + 10,990922);
  INSERT INTO public.automation_jobs(job_type,idempotency_key,target_key,request_payload)
    SELECT 'NATIONAL_SUPPORT','T_ADHOC_JOB:legacy','national-support:' || id,
      jsonb_build_object('intent','direct','target_id',id,'code',code,'year',year,'period',period)
    FROM public.measurement_target_business WHERE code = 'T_ADHOC_JOB';
  FOR sample IN SELECT t.id,t.code,t.year,t.period FROM public.measurement_target_business t
    WHERE t.code IN ('T_ADHOC_JNL','T_ADHOC_DATE','T_ADHOC_PRELIM','T_ADHOC_JOB')
  LOOP
    SELECT reason INTO exclusion FROM public.carry_measurement_targets(
      jsonb_build_array(to_jsonb(sample)),future_year,'하반기',true);
    ASSERT exclusion LIKE CASE sample.code
      WHEN 'T_ADHOC_JNL' THEN '원본 주기에 등록된 측정일지%'
      WHEN 'T_ADHOC_DATE' THEN '원본 주기에 저장된 측정 일정%'
      WHEN 'T_ADHOC_PRELIM' THEN '원본 주기에 진행 중인 예비조사%'
      WHEN 'T_ADHOC_JOB' THEN '진행 중인 자동화%' END, exclusion;
  END LOOP;
END
$$;

-- Verify ordinary plan generation against the production columns.
DO $$
DECLARE
  y integer := extract(year FROM now())::integer + 2;
  payload jsonb;
  target public.measurement_target_business;
BEGIN
  INSERT INTO public.business_info(code,business_name) VALUES ('T_PLAN_CANON','합성 일반 계획');
  payload := jsonb_build_array(jsonb_build_object(
    'code','T_PLAN_CANON','year',y,'period','상반기','business_name','합성 일반 계획',
    'previous_measurement_date',make_date(y-1,12,1),'previous_measurement_period','하반기',
    'future_measurement_period',6,'is_registered','미실시'));
  SELECT * INTO STRICT target FROM public.write_generated_measurement_target_plans(payload);
  ASSERT target.previous_measurement_date = make_date(y-1,12,1)
    AND target.previous_measurement_period = '하반기' AND target.is_registered = '미실시';
  UPDATE public.measurement_target_business SET measurement_date = make_date(y,5,1)::text,
    measurement_end_date = make_date(y,5,2), is_registered = '실시', national_support_status = '비대상'
    WHERE id = target.id;
  SELECT * INTO STRICT target FROM public.write_generated_measurement_target_plans(payload);
  ASSERT target.measurement_date = make_date(y,5,1)::text AND target.measurement_end_date = make_date(y,5,2)
    AND target.is_registered = '실시' AND target.national_support_status = '비대상',
    'Regeneration preserves existing period-specific scheduling and support status';
END
$$;

-- Completed decisions are retained on the source and never copied to the destination.
DO $$
DECLARE
  y integer := extract(year FROM now())::integer + 1;
  fixture record;
  source_id bigint;
  payload jsonb;
  original_app jsonb;
  actual_app jsonb;
  target public.measurement_target_business;
BEGIN
  FOR fixture IN SELECT * FROM (VALUES
    ('T_SUP_OK','대상','상반기','하반기','COMPLETED','SUPPORT'),
    ('T_SUP_NO','비대상','상반기','하반기(수시)','COMPLETED','NON_SUPPORT'),
    ('T_SUP_NO_REG','비대상','상반기','하반기','COMPLETED','NON_SUPPORT'),
    ('T_SUP_LEGACY_ACTIVE','대상','상반기','하반기','PENDING',NULL),
    ('T_SUP_UNRESOLVED','대상','상반기','하반기','CONFIRM_REQUIRED','APPLIED_WAITING_RESULT')
  ) AS f(code, support_status, src_period, dst_period, job_status, result_code)
  LOOP
    INSERT INTO public.business_info(code,business_name) VALUES (fixture.code,'합성 건강디딤돌');
    INSERT INTO public.measurement_target_business(code,year,period,business_name,is_registered,national_support_status,sync_status)
      VALUES(fixture.code,y,fixture.src_period,'합성 건강디딤돌','미실시',fixture.support_status,'성공')
      RETURNING id INTO source_id;
    INSERT INTO public.national_support_application(code,year,period,national_support_status,status_source,result,application_status)
      VALUES(fixture.code,y,fixture.src_period,fixture.support_status,'confirmed_result',fixture.support_status,'○');
    SELECT to_jsonb(a) INTO original_app FROM public.national_support_application a
      WHERE a.code=fixture.code AND a.year=y AND a.period=fixture.src_period;
    INSERT INTO public.automation_jobs(job_type,idempotency_key,request_payload,status,result_code)
      VALUES('NATIONAL_SUPPORT',fixture.code||':history',
        jsonb_build_object('code',fixture.code,'year',y,'period',fixture.src_period),fixture.job_status,fixture.result_code);
    payload := jsonb_build_array(jsonb_build_object('id',source_id,'code',fixture.code,'year',y,'period',fixture.src_period));
    IF fixture.job_status IN ('PENDING','CONFIRM_REQUIRED') THEN
      ASSERT (SELECT result FROM public.carry_measurement_targets(payload,y,fixture.dst_period,false))='excluded';
      ASSERT (SELECT result FROM public.carry_measurement_targets(payload,y,fixture.dst_period,true))='excluded';
      ASSERT (SELECT is_registered FROM public.measurement_target_business WHERE id=source_id)='미실시';
    ELSE
      ASSERT (SELECT result FROM public.carry_measurement_targets(payload,y,fixture.dst_period,false))='eligible';
      ASSERT (SELECT result FROM public.carry_measurement_targets(payload,y,fixture.dst_period,true))='carried';
      SELECT * INTO STRICT target FROM public.measurement_target_business WHERE carried_from_target_id=source_id;
      ASSERT target.is_registered='미실시';
      ASSERT target.national_support_status IS NOT DISTINCT FROM
        CASE WHEN fixture.dst_period LIKE '%(수시)' THEN '비대상' ELSE NULL END;
      ASSERT NOT EXISTS(SELECT 1 FROM public.national_support_application a
        WHERE a.code=fixture.code AND a.year=y AND a.period=fixture.dst_period);
      ASSERT (SELECT national_support_status FROM public.measurement_target_business WHERE id=source_id)=fixture.support_status;
      ASSERT (SELECT status FROM public.automation_jobs WHERE idempotency_key=fixture.code||':history')='COMPLETED';
      ASSERT NOT public.national_support_d2_target_is_eligible(
        (SELECT t FROM public.measurement_target_business t WHERE id=source_id));
    END IF;
    SELECT to_jsonb(a) INTO actual_app FROM public.national_support_application a
      WHERE a.code=fixture.code AND a.year=y AND a.period=fixture.src_period;
    ASSERT actual_app IS NOT DISTINCT FROM original_app, 'Original support application must not change';
  END LOOP;
END
$$;

ROLLBACK;
