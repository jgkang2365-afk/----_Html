BEGIN;

CREATE FUNCTION pg_temp.reject_clear()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.code = 'NSCLEAR' AND NEW.national_support_status IS NULL THEN
    RAISE EXCEPTION 'injected_target_write_failure';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reject_clear BEFORE UPDATE ON public.measurement_target_business
FOR EACH ROW EXECUTE FUNCTION pg_temp.reject_clear();

DO $$
DECLARE
  t public.measurement_target_business;
BEGIN
  ASSERT NOT has_function_privilege('authenticated','public.set_manual_national_support_status(bigint,text,text,integer,text)','EXECUTE');
  ASSERT has_function_privilege('service_role','public.set_manual_national_support_status(bigint,text,text,integer,text)','EXECUTE');

  INSERT INTO public.business_info(code,business_name,representative_name) VALUES ('NSCLEAR','해제 합성','합성대표');
  INSERT INTO public.measurement_target_business(code,year,period,business_name,is_registered,
    representative_name,industrial_accident_number,commencement_number,sync_status,national_support_status)
    VALUES ('NSCLEAR',2026,'하반기','해제 합성','미실시','합성대표','10000000001','00000000000','수동확정','비대상')
    RETURNING * INTO t;
  BEGIN
    PERFORM public.set_manual_national_support_status(t.id,'RESET',t.code,t.year,t.period);
    RAISE EXCEPTION 'injected error did not occur';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'injected_target_write_failure' THEN RAISE; END IF;
  END;
  ASSERT EXISTS (SELECT 1 FROM public.national_support_application WHERE code=t.code AND year=t.year AND period=t.period
    AND status_source='manual_internal' AND national_support_status='비대상'), 'Application change rolled back';
END $$;
DROP TRIGGER reject_clear ON public.measurement_target_business;

DO $$
DECLARE
  t public.measurement_target_business;
  request jsonb;
  queued public.automation_jobs;
BEGIN
  SELECT * INTO STRICT t FROM public.measurement_target_business WHERE code='NSCLEAR';
  BEGIN
    PERFORM public.set_manual_national_support_status(t.id,NULL,t.code,t.year,t.period);
    RAISE EXCEPTION 'NULL accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'NATIONAL_SUPPORT_MANUAL_STATUS_INVALID' THEN RAISE; END IF;
  END;
  BEGIN
    PERFORM public.set_manual_national_support_status(t.id,'RESET',t.code,t.year,'상반기');
    RAISE EXCEPTION 'Wrong period accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'NATIONAL_SUPPORT_TARGET_KEY_MISMATCH' THEN RAISE; END IF;
  END;
  INSERT INTO public.national_support_application(code,year,period,status_source,national_support_status,result,
    application_status,representative_name)
    VALUES (t.code,t.year,'상반기','confirmed_result','대상','지원','○','다른주기대표');
  t := public.set_manual_national_support_status(t.id,'RESET',t.code,t.year,t.period);
  ASSERT t.national_support_status IS NULL AND t.sync_status='조회대기'
    AND t.national_support_manual_reset_at IS NOT NULL;
  ASSERT EXISTS (SELECT 1 FROM public.national_support_application WHERE code=t.code AND year=t.year AND period=t.period
    AND national_support_status IS NULL AND status_source IS NULL AND result IS NULL AND application_status IS NULL);
  UPDATE public.measurement_target_business SET national_support_status='비대상',sync_status='수동확정' WHERE id=t.id;
  ASSERT (SELECT national_support_status IS NULL FROM public.measurement_target_business WHERE id=t.id),
    'Stale target import cannot restore the cleared value';
  ASSERT NOT EXISTS (SELECT 1 FROM public.automation_jobs WHERE request_payload->>'code'=t.code),
    'No date means no automatic or direct job from a clear';

  request := jsonb_build_object('target_id',t.id,'code',t.code,'year',t.year,'period',t.period,
    'intent','direct','mode','apply_if_missing','sanjae','10000000001','commencement','00000000000','representative','합성대표');
  queued := public.enqueue_direct_national_support_job('NSCLEAR:active',request,9001);
  BEGIN
    PERFORM public.set_manual_national_support_status(t.id,'RESET',t.code,t.year,t.period);
    RAISE EXCEPTION 'Active direct request did not protect the target';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'NATIONAL_SUPPORT_MANUAL_JOB_ACTIVE' THEN RAISE; END IF;
  END;
  UPDATE public.automation_jobs SET status='CANCELLED',finished_at=now() WHERE id=queued.id;

  INSERT INTO public.measurement_journal(code,measurement_year,measurement_period,designated_office,business_name,
    national_support_status,deposit_date_national,deposit_amount_national)
    VALUES (t.code,t.year,t.period,'합성','해제 합성','대상','2026-12-01',12345);
  UPDATE public.national_support_application SET status_source='confirmed_result',national_support_status='대상',
    result='지원',application_status='○',representative_name='공식대표'
    WHERE code=t.code AND year=t.year AND period=t.period;
  PERFORM public.set_manual_national_support_status(t.id,'비대상',t.code,t.year,t.period);
  t := public.set_manual_national_support_status(t.id,'RESET',t.code,t.year,t.period);
  ASSERT t.national_support_status IS NULL;
  ASSERT (SELECT count(*) FROM public.national_support_application WHERE code=t.code AND year=t.year AND
    national_support_status='대상' AND status_source='confirmed_result' AND result='지원' AND application_status='○'
    AND ((period=t.period AND representative_name='공식대표') OR (period='상반기' AND representative_name='다른주기대표')))=2;
  ASSERT EXISTS (SELECT 1 FROM public.measurement_journal WHERE code=t.code AND measurement_year=t.year
    AND measurement_period=t.period AND national_support_status='대상'
    AND deposit_date_national='2026-12-01' AND deposit_amount_national=12345);
  UPDATE public.measurement_target_business SET national_support_status='대상',sync_status='성공' WHERE id=t.id;
  ASSERT (SELECT national_support_status IS NULL FROM public.measurement_target_business WHERE id=t.id),
    'Preserved official history is older than the explicit clear';
  queued := public.enqueue_direct_national_support_job('NSCLEAR:journal',request,9001);
  ASSERT queued.request_payload->>'mode' = 'lookup_only' AND queued.request_payload->>'lookup_only_reason' = 'JOURNAL_REGISTERED';
  UPDATE public.automation_jobs SET status='CANCELLED',finished_at=now() WHERE id=queued.id;
END $$;

DO $$
DECLARE
  t public.measurement_target_business;
BEGIN
  INSERT INTO public.business_info(code,business_name,representative_name) VALUES ('NSCLEARF','해제 일정','합성대표');
  INSERT INTO public.measurement_target_business(code,year,period,business_name,is_registered,measurement_date,
    representative_name,industrial_accident_number,commencement_number,sync_status,national_support_status)
    VALUES ('NSCLEARF',2026,'하반기','해제 일정','미실시',((now() AT TIME ZONE 'Asia/Seoul')::date+5)::text,
      '합성대표','10000000001','00000000000','수동확정','대상') RETURNING * INTO t;
  ASSERT NOT EXISTS (SELECT 1 FROM public.automation_jobs WHERE request_payload->>'code'=t.code);
  PERFORM public.set_manual_national_support_status(t.id,'RESET',t.code,t.year,t.period);
  ASSERT (SELECT count(*) FROM public.automation_jobs
    WHERE request_payload->>'code'=t.code AND request_payload->>'schedule'='d2' AND status='PENDING')=1,
    'A future eligible target reserves only after the manual application row has cleared';
END $$;
DO $$
DECLARE
  t public.measurement_target_business;
BEGIN
  UPDATE public.national_support_portal_gate SET paused_reason=NULL,resume_after=NULL,next_start_at=NULL;
  INSERT INTO public.business_info(code,business_name,representative_name) VALUES ('NSRECHECK','판정 재확인','합성대표');
  INSERT INTO public.measurement_target_business(code,year,period,business_name,is_registered,
    representative_name,industrial_accident_number,commencement_number,sync_status,national_support_status)
    VALUES ('NSRECHECK',2026,'하반기','판정 재확인','미실시','합성대표','10000000001','00000000000','수동확정','대상')
    RETURNING * INTO t;
  PERFORM public.set_manual_national_support_status(t.id,'RESET',t.code,t.year,t.period);
  PERFORM public.enqueue_direct_national_support_job('NSRECHECK:lookup',jsonb_build_object(
    'target_id',t.id,'code',t.code,'year',t.year,'period',t.period,'intent','direct','mode','lookup_only',
    'sanjae','10000000001','commencement','00000000000','representative','합성대표'),9001);
END $$;

DO $$
DECLARE
  picked jsonb := public.claim_next_national_support_job('recheck-fixture')->'job';
  payload jsonb := picked->'request_payload';
  job_id uuid := (picked->>'id')::uuid;
  target_id bigint := (payload->>'target_id')::bigint;
BEGIN
  ASSERT payload->>'code' = 'NSRECHECK';
  ASSERT public.begin_national_support_lookup(job_id,'recheck-fixture',payload);
  PERFORM public.complete_national_support_portal_job(job_id,'recheck-fixture','COMPLETED','NON_SUPPORT',
    '{}',NULL,NULL,target_id,'성공',NULL);
  ASSERT EXISTS (SELECT 1 FROM public.measurement_target_business WHERE id=target_id
    AND national_support_status='비대상' AND sync_status='성공');
  BEGIN
    PERFORM public.enqueue_direct_national_support_job('NSRECHECK:confirmed',payload,9001);
    RAISE EXCEPTION 'Freshly confirmed target queued again';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'NATIONAL_SUPPORT_CONFIRMED_SKIP' THEN RAISE; END IF;
  END;
END $$;

ROLLBACK;
