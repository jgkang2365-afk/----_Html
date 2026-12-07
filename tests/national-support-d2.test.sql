-- Run with psql -v ON_ERROR_STOP=1 against the isolated synthetic database.
BEGIN;
UPDATE public.national_support_portal_gate
  SET paused_reason = NULL, resume_after = NULL, next_start_at = NULL, consecutive_site_failures = 0;
DO $$
BEGIN
  IF public.national_support_d2_available_at(DATE '2027-01-04', TIMESTAMPTZ '2026-12-30 00:00+00')
      IS DISTINCT FROM TIMESTAMPTZ '2027-01-02 08:00+00' THEN
    RAISE EXCEPTION 'D-2 must use Saturday 17:00 KST across a year boundary';
  END IF;
  IF public.national_support_d2_available_at(DATE '2027-01-04', TIMESTAMPTZ '2027-01-02 16:05+00')
      IS DISTINCT FROM TIMESTAMPTZ '2027-01-02 16:05+00' THEN
    RAISE EXCEPTION 'D-1 is due immediately';
  END IF;
  IF public.national_support_d2_available_at(DATE '2027-01-04', TIMESTAMPTZ '2027-01-03 15:00+00')
      IS NOT NULL THEN
    RAISE EXCEPTION 'KST measurement day must not produce an automatic lookup';
  END IF;
END $$;

DO $$
DECLARE
  kst_today date := (now() AT TIME ZONE 'Asia/Seoul')::date;
  target_id bigint;
  reserve_id uuid;
  claim jsonb;
  payload jsonb;
  direct_job public.automation_jobs;
BEGIN
  ASSERT NOT has_function_privilege('authenticated', 'public.begin_national_support_lookup(uuid,text,jsonb)', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.resume_national_support_portal(bigint)', 'EXECUTE');
  ASSERT has_function_privilege('service_role', 'public.enqueue_direct_national_support_job(text,jsonb,bigint)', 'EXECUTE');

  INSERT INTO public.business_info(code,business_name,representative_name)
    VALUES ('D2FIXTURE','D-2 합성 사업장','합성대표');
  INSERT INTO public.measurement_target_business
    (code, year, period, business_name, is_registered, industrial_accident_number, commencement_number, representative_name)
    VALUES ('D2FIXTURE', 2026, '하반기', 'D-2 합성 사업장', '미실시', '10000000001', '00000000000', '합성대표')
    RETURNING id INTO target_id;
  ASSERT NOT EXISTS (SELECT 1 FROM public.automation_jobs j WHERE j.request_payload->>'target_id' = target_id::text),
    'No date means no reservation';

  UPDATE public.measurement_target_business SET
    measurement_date = (kst_today + 10)::text,
    daily_staff = jsonb_build_array(jsonb_build_object('date', kst_today + 10), jsonb_build_object('date', '2027-02-30'), jsonb_build_object('date', kst_today + 8))
    WHERE id = target_id;
  SELECT id INTO STRICT reserve_id FROM public.automation_jobs j WHERE j.request_payload->>'target_id' = target_id::text;
  ASSERT EXISTS (SELECT 1 FROM public.automation_jobs WHERE id = reserve_id
    AND available_at = ((kst_today + 6) + time '17:00') AT TIME ZONE 'Asia/Seoul'
    AND status = 'PENDING' AND portal_started_at IS NULL AND target_key IS NULL), 'First saved day drives booking';

  UPDATE public.measurement_target_business SET measurement_date = (kst_today + 6)::text, daily_staff = null WHERE id = target_id;
  ASSERT EXISTS (SELECT 1 FROM public.automation_job_signals WHERE job_id = reserve_id
    AND available_at = ((kst_today + 4) + time '17:00') AT TIME ZONE 'Asia/Seoul'), 'Moved reservation signals its new date';
  UPDATE public.measurement_target_business SET measurement_date = null WHERE id = target_id;
  ASSERT EXISTS (SELECT 1 FROM public.automation_jobs WHERE id = reserve_id AND status = 'CANCELLED'), 'Deletion cancels reservation';

  UPDATE public.measurement_target_business SET measurement_date = (kst_today + 1)::text WHERE id = target_id;
  payload := jsonb_build_object('target_id',target_id,'code','D2FIXTURE','year',2026,'period','하반기',
    'intent','direct','mode','lookup_only','sanjae','10000000001','commencement','00000000000','representative','합성대표');
  direct_job := public.enqueue_direct_national_support_job('D2FIXTURE:direct',payload,9001);
  ASSERT direct_job.id IS NOT NULL AND direct_job.id <> reserve_id, 'Future reservation never blocks direct lookup';
  ASSERT (public.enqueue_direct_national_support_job('D2FIXTURE:other',payload,9001)).id = direct_job.id,
    'Concurrent/repeated direct lookup has one active lane';
  claim := public.claim_next_national_support_job('direct-worker');
  ASSERT claim->'job'->>'id' = direct_job.id::text, 'Due direct request takes its lane before D-2';
  ASSERT NOT (public.claim_next_national_support_job('contender') ? 'job'), 'Global claim excludes a second worker';
  ASSERT public.begin_national_support_lookup(direct_job.id,'direct-worker',payload), 'Direct lookup can start';
  PERFORM public.complete_national_support_portal_job(direct_job.id,'direct-worker','COMPLETED','LOOKUP_NO_RESULT',
    '{}',null,null,target_id,'조회대기',null);
  claim := public.claim_next_national_support_job('auto-worker');
  ASSERT claim->'job'->>'id' = reserve_id::text, 'D-1 late save is eligible';
  payload := claim->'job'->'request_payload' || jsonb_build_object('sanjae','10000000001',
    'commencement','00000000000','representative','합성대표');

  INSERT INTO public.measurement_journal (code,measurement_year,measurement_period,designated_office,business_name)
    VALUES ('D2FIXTURE',2026,'하반기','합성','D-2 합성 사업장');
  ASSERT NOT public.begin_national_support_lookup(reserve_id,'auto-worker',payload), 'Last-moment journal prevents lookup';
  DELETE FROM public.measurement_journal WHERE code = 'D2FIXTURE';
  ASSERT NOT public.begin_national_support_lookup(reserve_id,'auto-worker',payload || '{"representative":"다른대표"}'),
    'Stale representative never leaves host';
  ASSERT public.begin_national_support_lookup(reserve_id,'auto-worker',payload), 'Valid D-1 starts exactly once';
  ASSERT NOT public.begin_national_support_lookup(reserve_id,'auto-worker',payload), 'Duplicate marker cannot start again';
  ASSERT public.national_support_application_window(reserve_id,'auto-worker');
  INSERT INTO public.measurement_journal (code,measurement_year,measurement_period,designated_office,business_name)
    VALUES ('D2FIXTURE',2026,'하반기','합성','D-2 합성 사업장');
  ASSERT NOT public.national_support_application_window(reserve_id,'auto-worker'), 'Last-moment journal prevents application';
  ASSERT NOT public.mark_national_support_effect_started(reserve_id,'auto-worker');
  DELETE FROM public.measurement_journal WHERE code = 'D2FIXTURE';

  PERFORM public.record_national_support_portal_outcome(reserve_id,'auto-worker','portal_restricted',now() + interval '1 hour');
  PERFORM public.complete_national_support_portal_job(reserve_id,'auto-worker','FAILED',null,
    null,'mock_block','접근 제한',target_id,'실패','접근 제한');
  UPDATE public.measurement_target_business SET measurement_date = (kst_today + 5)::text WHERE id = target_id;
  ASSERT (SELECT count(*) FROM public.automation_jobs WHERE idempotency_key LIKE 'national-support:d2:%D2FIXTURE%') = 1;
  ASSERT EXISTS (SELECT 1 FROM public.automation_jobs WHERE id = reserve_id AND status = 'FAILED' AND portal_started_at IS NOT NULL),
    'An error after external start consumes the cycle even after rescheduling';
  ASSERT NOT (public.claim_next_national_support_job('restarted') ? 'job');
  ASSERT NOT public.resume_national_support_portal(9001), 'Retry-After must elapse before any resume';
  BEGIN
    PERFORM public.enqueue_direct_national_support_job('D2FIXTURE:paused',payload || '{"intent":"direct","mode":"lookup_only"}',9001);
    RAISE EXCEPTION 'Paused direct enqueue accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'NATIONAL_SUPPORT_PORTAL_PAUSED' THEN RAISE; END IF;
  END;
  UPDATE public.national_support_portal_gate SET resume_after = null, next_start_at = null;
  ASSERT public.resume_national_support_portal(9001);
  ASSERT NOT (public.claim_next_national_support_job('restarted') ? 'job'), 'Resume does not replay old work';

  PERFORM public.set_manual_national_support_status(target_id, '비대상','D2FIXTURE',2026,'하반기');
  payload := payload - 'schedule' - 'measurement_day' || '{"intent":"direct","mode":"lookup_only"}';
  BEGIN
    PERFORM public.enqueue_direct_national_support_job('D2FIXTURE:confirmed',payload,9001);
    RAISE EXCEPTION 'Confirmed target queued';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'NATIONAL_SUPPORT_CONFIRMED_SKIP' THEN RAISE; END IF;
  END;
  PERFORM public.set_manual_national_support_status(target_id, 'RESET','D2FIXTURE',2026,'하반기');
  ASSERT (SELECT count(*) FROM public.automation_jobs WHERE idempotency_key LIKE 'national-support:d2:%D2FIXTURE%') = 1;
  direct_job := public.enqueue_direct_national_support_job('D2FIXTURE:reset',payload,9001);
  claim := public.claim_next_national_support_job('restarted');
  ASSERT claim->'job'->>'id' = direct_job.id::text, 'Explicitly cleared target can be looked up';
  ASSERT public.begin_national_support_lookup(direct_job.id,'restarted',direct_job.request_payload);
  PERFORM public.complete_national_support_portal_job(direct_job.id,'restarted','COMPLETED','LOOKUP_NO_RESULT',
    '{}',null,null,target_id,'조회대기',null);
  ASSERT EXISTS (SELECT 1 FROM public.measurement_target_business WHERE id = target_id
    AND national_support_status IS NULL AND sync_status = '조회대기'), 'No result preserves the clear';
END $$;

DO $$
DECLARE
  target_id bigint;
  portal_job uuid;
  payload jsonb;
  today date := (now() AT TIME ZONE 'Asia/Seoul')::date;
BEGIN
  INSERT INTO public.business_info(code,business_name,representative_name)
    VALUES ('D2STALE','복구 합성 사업장','합성대표');
  INSERT INTO public.measurement_target_business
    (code,year,period,business_name,is_registered,measurement_date,
      industrial_accident_number,commencement_number,representative_name,national_support_status)
    VALUES ('D2STALE',2026,'하반기','복구 합성 사업장','실시',(today + 1)::text,
      '10000000001','00000000000','합성대표','대상') RETURNING id INTO target_id;
  ASSERT NOT EXISTS (SELECT 1 FROM public.automation_jobs j WHERE j.request_payload->>'code' = 'D2STALE'),
    'An initially confirmed target has no D-2 job';
  UPDATE public.measurement_target_business SET national_support_status = null WHERE id = target_id;
  payload := public.claim_next_national_support_job('worker-before-restart')->'job'->'request_payload';
  SELECT id INTO STRICT portal_job FROM public.automation_jobs j WHERE j.request_payload->>'code' = 'D2STALE';
  ASSERT public.begin_national_support_lookup(portal_job,'worker-before-restart',payload ||
    '{"sanjae":"10000000001","commencement":"00000000000","representative":"합성대표"}');
  ASSERT public.mark_national_support_effect_started(portal_job,'worker-before-restart');
  ASSERT NOT public.mark_national_support_effect_started(portal_job,'worker-before-restart');
  UPDATE public.automation_jobs SET worker_lease_expires_at = now() - interval '1 second' WHERE id = portal_job;
  PERFORM public.recover_national_support_worker();
  ASSERT EXISTS (SELECT 1 FROM public.automation_jobs WHERE id = portal_job
    AND status = 'CONFIRM_REQUIRED' AND result_code = 'APPLICATION_UNCERTAIN' AND finished_at IS NOT NULL);
  ASSERT (SELECT paused_reason FROM public.national_support_portal_gate) = 'local_failure';
  ASSERT public.resume_national_support_portal(9001);
  ASSERT (public.enqueue_direct_national_support_job('D2STALE:reapply',
    payload - 'schedule' - 'measurement_day' || '{"intent":"direct","mode":"apply_if_missing"}',9001))
      .request_payload->>'mode' = 'lookup_only', 'Uncertain effect permits lookup only';
END $$;
ROLLBACK;
