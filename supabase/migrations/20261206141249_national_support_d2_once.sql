-- The common queue carries the reservation. portal_started_at is written only
-- at the worker's first navigation boundary, independently of application effects.
ALTER TABLE public.automation_jobs ADD COLUMN portal_started_at timestamptz;

CREATE INDEX automation_jobs_national_support_cycle_idx ON public.automation_jobs
  ((request_payload->>'code'), (request_payload->>'year'), (request_payload->>'period'))
  WHERE job_type = 'NATIONAL_SUPPORT';

CREATE TABLE public.national_support_portal_gate (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  paused_reason text,
  resume_after timestamptz,
  next_start_at timestamptz,
  consecutive_site_failures integer NOT NULL DEFAULT 0,
  resumed_by bigint,
  changed_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.national_support_portal_gate DEFAULT VALUES;
ALTER TABLE public.national_support_portal_gate ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.national_support_portal_gate FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.national_support_portal_gate TO service_role;

CREATE FUNCTION public.national_support_d2_available_at(measurement_day date, as_of timestamptz)
RETURNS timestamptz LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN measurement_day > (as_of AT TIME ZONE 'Asia/Seoul')::date
    THEN greatest(((measurement_day - 2) + time '17:00') AT TIME ZONE 'Asia/Seoul', as_of)
    END
$$;

-- Ignore malformed legacy entries before using the existing first-day rule.
CREATE FUNCTION public.national_support_measurement_day(target public.measurement_target_business)
RETURNS date LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT public.preliminary_survey_v2_first_measurement_date(
    (SELECT btrim(part) FROM unnest(string_to_array(target.measurement_date, ',')) WITH ORDINALITY value(part, position)
      WHERE btrim(part) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND pg_input_is_valid(btrim(part),'date')
      ORDER BY position LIMIT 1),
    (SELECT jsonb_agg(jsonb_build_object('date',btrim(day->>'date')))
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(target.daily_staff) = 'array'
        THEN target.daily_staff ELSE '[]'::jsonb END) day
      WHERE btrim(day->>'date') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND pg_input_is_valid(btrim(day->>'date'),'date'))
  )
$$;

CREATE FUNCTION public.national_support_d2_target_is_eligible(target public.measurement_target_business)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce(target.is_registered IN ('미실시','실시'), false)
    AND target.code IS NOT NULL AND target.year IS NOT NULL AND target.period IS NOT NULL
    AND target.period NOT LIKE '%(수시)%'
    AND target.national_support_status IS DISTINCT FROM '대상'
    AND target.national_support_status IS DISTINCT FROM '비대상'
    AND NOT EXISTS (SELECT 1 FROM public.measurement_journal j
      WHERE j.code = target.code AND j.measurement_year = target.year AND j.measurement_period = target.period)
    AND NOT EXISTS (SELECT 1 FROM public.national_support_application a
      WHERE a.code = target.code AND a.year = target.year AND a.period = target.period
        AND (a.national_support_status IN ('대상','비대상') OR a.result IN ('SUPPORT','NON_SUPPORT')))
    AND NOT EXISTS (SELECT 1 FROM public.automation_jobs j WHERE j.job_type = 'NATIONAL_SUPPORT'
      AND j.request_payload->>'code' = target.code AND j.request_payload->>'year' = target.year::text
      AND j.request_payload->>'period' = target.period
      AND (j.status = 'CONFIRM_REQUIRED' OR j.result_code IN ('APPLIED_WAITING_RESULT', 'ALREADY_APPLIED')));
$$;

CREATE FUNCTION public.reserve_national_support_d2(p_target_id bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  target public.measurement_target_business;
  measurement_day date;
  due_at timestamptz;
  reservation_key text;
BEGIN
  SELECT * INTO target FROM public.measurement_target_business WHERE id = p_target_id FOR UPDATE;
  IF FOUND AND public.national_support_d2_target_is_eligible(target) THEN
    measurement_day := public.national_support_measurement_day(target);
    due_at := public.national_support_d2_available_at(measurement_day, statement_timestamp());
    reservation_key := 'national-support:d2:' || jsonb_build_array(target.code,target.year,target.period)::text;
  END IF;

  UPDATE public.automation_jobs
    SET status = 'CANCELLED', progress_stage = '자동 조회 예약 취소', finished_at = now(), updated_at = now()
    WHERE job_type = 'NATIONAL_SUPPORT' AND status = 'PENDING'
      AND request_payload->>'schedule' = 'd2' AND request_payload->>'target_id' = p_target_id::text
      AND (due_at IS NULL OR idempotency_key <> reservation_key);
  IF due_at IS NULL THEN RETURN; END IF;

  INSERT INTO public.automation_jobs AS job
    (job_type, idempotency_key, request_payload, available_at, progress_stage)
  VALUES ('NATIONAL_SUPPORT', reservation_key,
    jsonb_build_object('schedule','d2','intent','automatic','mode','apply_if_missing',
      'target_id',target.id,'code',target.code,'year',target.year,'period',target.period,
      'measurement_day',measurement_day,
      'source_revision',md5(jsonb_build_array(target.industrial_accident_number,target.commencement_number,
        target.representative_name,target.manager_name,target.manager_mobile)::text)),
    due_at, '자동 조회 예정')
  ON CONFLICT (idempotency_key) DO UPDATE
    SET request_payload = EXCLUDED.request_payload, status = 'PENDING',
        target_key = NULL, available_at = EXCLUDED.available_at, claimed_at = NULL, started_at = NULL,
        worker_id = NULL, worker_lease_expires_at = NULL, finished_at = NULL,
        result_code = NULL, result_payload = NULL, error_code = NULL, error_message = NULL,
        progress_percent = 0, progress_stage = EXCLUDED.progress_stage, updated_at = now()
    WHERE job.portal_started_at IS NULL AND job.effect_started_at IS NULL
      AND job.status IN ('PENDING','CANCELLED','COMPLETED','FAILED')
      AND (job.status = 'CANCELLED' OR job.request_payload IS DISTINCT FROM EXCLUDED.request_payload);
END;
$$;

CREATE FUNCTION public.sync_national_support_d2_reservation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM public.reserve_national_support_d2(OLD.id);
  ELSE
    PERFORM public.reserve_national_support_d2(NEW.id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER sync_national_support_d2_reservation
  AFTER INSERT OR UPDATE OF code, year, period, measurement_date, daily_staff, is_registered,
    national_support_status, industrial_accident_number, commencement_number, representative_name, manager_name, manager_mobile OR DELETE
  ON public.measurement_target_business
  FOR EACH ROW EXECUTE FUNCTION public.sync_national_support_d2_reservation();

-- The row lock serializes every health worker and direct enqueue. Future D-2
-- reservations have no target lane until claimed; users can query before D-2.
CREATE FUNCTION public.claim_next_national_support_job(p_worker_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  gate public.national_support_portal_gate;
  picked public.automation_jobs;
  clock_now timestamptz := statement_timestamp();
  lease_end timestamptz;
BEGIN
  SELECT * INTO STRICT gate FROM public.national_support_portal_gate FOR UPDATE;
  IF gate.paused_reason IS NOT NULL THEN RETURN '{}'::jsonb; END IF;
  SELECT min(worker_lease_expires_at) INTO lease_end FROM public.automation_jobs
    WHERE job_type = 'NATIONAL_SUPPORT' AND status IN ('RUNNING','CANCEL_REQUESTED');
  IF lease_end IS NOT NULL THEN RETURN jsonb_build_object('wake_at', lease_end); END IF;
  IF gate.next_start_at > clock_now THEN
    RETURN jsonb_build_object('wake_at', gate.next_start_at);
  END IF;

  SELECT j.* INTO picked FROM public.automation_jobs j
    WHERE j.job_type = 'NATIONAL_SUPPORT' AND j.status = 'PENDING'
      AND j.available_at <= clock_now AND j.portal_started_at IS NULL
      AND (j.request_payload->>'schedule' = 'd2' OR j.request_payload->>'intent' = 'direct')
      AND (j.request_payload->>'schedule' IS DISTINCT FROM 'd2' OR NOT EXISTS
        (SELECT 1 FROM public.automation_jobs direct
         WHERE direct.job_type = 'NATIONAL_SUPPORT'
           AND direct.target_key = 'national-support:' || (j.request_payload->>'target_id')
           AND (direct.status = 'PENDING' AND direct.available_at <= clock_now
             OR direct.status = 'CONFIRM_REQUIRED')))
    ORDER BY (j.request_payload->>'schedule' = 'd2') NULLS FIRST, j.available_at, j.created_at, j.id
    LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN '{}'::jsonb; END IF;

  UPDATE public.automation_jobs SET status = 'RUNNING', worker_id = p_worker_id,
    target_key = 'national-support:' || (picked.request_payload->>'target_id'),
    claimed_at = clock_now, started_at = clock_now, updated_at = clock_now,
    worker_lease_expires_at = clock_now + interval '10 minutes'
    WHERE id = picked.id RETURNING * INTO picked;
  RETURN jsonb_build_object('job', to_jsonb(picked), 'wake_at', picked.worker_lease_expires_at);
END;
$$;

CREATE FUNCTION public.enqueue_direct_national_support_job(
  p_key text, p_payload jsonb, p_requested_by bigint
) RETURNS public.automation_jobs LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  gate public.national_support_portal_gate;
  queued public.automation_jobs;
  lane text := 'national-support:' || (p_payload->>'target_id');
BEGIN
  SELECT * INTO STRICT gate FROM public.national_support_portal_gate FOR UPDATE;
  IF gate.paused_reason IS NOT NULL THEN RAISE EXCEPTION 'NATIONAL_SUPPORT_PORTAL_PAUSED'; END IF;
  IF p_payload->>'intent' IS DISTINCT FROM 'direct' OR
     coalesce(p_payload->>'mode','') NOT IN ('lookup_only','apply_if_missing') THEN
    RAISE EXCEPTION 'NATIONAL_SUPPORT_DIRECT_REQUEST_INVALID';
  END IF;

  -- An uncertain effect forbids another application. Lookup-only is how the
  -- operator checks it safely. The uncertain job remains in history.
  IF p_payload->>'mode' = 'apply_if_missing' AND EXISTS (
    SELECT 1 FROM public.automation_jobs j WHERE j.job_type = 'NATIONAL_SUPPORT'
      AND j.request_payload->>'code' = p_payload->>'code'
      AND j.request_payload->>'year' = p_payload->>'year'
      AND j.request_payload->>'period' = p_payload->>'period'
      AND (j.status = 'CONFIRM_REQUIRED' OR j.result_code IN ('APPLIED_WAITING_RESULT','ALREADY_APPLIED'))
  ) THEN RAISE EXCEPTION 'NATIONAL_SUPPORT_APPLICATION_UNCERTAIN'; END IF;

  SELECT * INTO queued FROM public.automation_jobs WHERE job_type = 'NATIONAL_SUPPORT'
    AND target_key = lane AND status IN ('PENDING','RUNNING','CANCEL_REQUESTED')
    AND (status <> 'PENDING' OR request_payload->>'schedule' IS DISTINCT FROM 'd2')
    ORDER BY created_at DESC LIMIT 1;
  IF FOUND THEN RETURN queued; END IF;

  INSERT INTO public.automation_jobs (job_type,idempotency_key,target_key,request_payload,requested_by)
    VALUES ('NATIONAL_SUPPORT',p_key,lane,p_payload,p_requested_by)
    ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = automation_jobs.updated_at
    RETURNING * INTO queued;
  RETURN queued;
END;
$$;

-- Called after the local browser is ready, before the first network navigation.
CREATE FUNCTION public.begin_national_support_lookup(p_job_id uuid, p_worker_id text, p_payload jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  target public.measurement_target_business;
  gate public.national_support_portal_gate;
  job public.automation_jobs;
  day date;
  due_at timestamptz;
  current_rep text;
BEGIN
  SELECT * INTO target FROM public.measurement_target_business
    WHERE id = (p_payload->>'target_id')::bigint FOR UPDATE;
  IF NOT FOUND OR target.code IS DISTINCT FROM p_payload->>'code'
    OR target.year IS DISTINCT FROM (p_payload->>'year')::integer
    OR target.period IS DISTINCT FROM p_payload->>'period'
    OR target.is_registered NOT IN ('미실시','실시') OR target.is_registered IS NULL
    OR target.period LIKE '%(수시)%' THEN RETURN false; END IF;

  SELECT * INTO STRICT gate FROM public.national_support_portal_gate FOR UPDATE;
  IF gate.paused_reason IS NOT NULL OR gate.next_start_at > statement_timestamp() THEN RETURN false; END IF;
  SELECT * INTO job FROM public.automation_jobs WHERE id = p_job_id AND job_type = 'NATIONAL_SUPPORT'
    AND worker_id = p_worker_id AND status = 'RUNNING' AND portal_started_at IS NULL
    AND worker_lease_expires_at > statement_timestamp()
    AND request_payload->>'target_id' = p_payload->>'target_id'
    AND request_payload->>'code' = p_payload->>'code'
    AND request_payload->>'year' = p_payload->>'year'
    AND request_payload->>'period' = p_payload->>'period'
    AND request_payload->>'schedule' IS NOT DISTINCT FROM p_payload->>'schedule' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF job.request_payload->>'mode' <> 'final_lookup' THEN
    SELECT coalesce(nullif(btrim(b.national_support_representative_name), ''),
      nullif(btrim(b.representative_name), ''), btrim(target.representative_name))
    INTO current_rep FROM public.business_info b WHERE b.code = target.code;
    current_rep := coalesce(current_rep, btrim(target.representative_name));
    IF current_rep IS DISTINCT FROM p_payload->>'representative'
      OR regexp_replace(coalesce(target.industrial_accident_number,''), '[^0-9]', '', 'g')
        IS DISTINCT FROM regexp_replace(p_payload->>'sanjae', '[^0-9]', '', 'g')
      OR regexp_replace(coalesce(target.commencement_number,''), '[^0-9]', '', 'g')
        IS DISTINCT FROM regexp_replace(p_payload->>'commencement', '[^0-9]', '', 'g')
    THEN RETURN false; END IF;
  END IF;

  IF job.request_payload->>'schedule' = 'd2' THEN
    day := public.national_support_measurement_day(target);
    due_at := public.national_support_d2_available_at(day, statement_timestamp());
    IF NOT public.national_support_d2_target_is_eligible(target) OR due_at IS NULL
      OR day::text IS DISTINCT FROM job.request_payload->>'measurement_day'
      OR due_at > statement_timestamp() THEN RETURN false; END IF;
  END IF;
  UPDATE public.automation_jobs SET portal_started_at = statement_timestamp(), request_payload = p_payload,
    updated_at = statement_timestamp() WHERE id = p_job_id;
  RETURN true;
END;
$$;

CREATE FUNCTION public.national_support_application_window(p_job_id uuid, p_worker_id text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.automation_jobs j
    JOIN public.measurement_target_business t ON t.id::text = j.request_payload->>'target_id'
    CROSS JOIN public.national_support_portal_gate gate
    WHERE j.id = p_job_id AND j.worker_id = p_worker_id AND j.status = 'RUNNING'
      AND j.worker_lease_expires_at > statement_timestamp()
      AND j.portal_started_at IS NOT NULL AND j.request_payload->>'mode' = 'apply_if_missing' AND gate.paused_reason IS NULL
      AND t.code = j.request_payload->>'code' AND t.year::text = j.request_payload->>'year'
      AND t.period = j.request_payload->>'period'
      AND public.national_support_d2_target_is_eligible(t)
      AND (j.request_payload->>'schedule' IS DISTINCT FROM 'd2' OR (
        public.national_support_measurement_day(t)::text = j.request_payload->>'measurement_day'
        AND public.national_support_measurement_day(t) > (statement_timestamp() AT TIME ZONE 'Asia/Seoul')::date))
  )
$$;

CREATE FUNCTION public.mark_national_support_effect_started(p_job_id uuid, p_worker_id text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.measurement_target_business t WHERE t.id = (
    SELECT (request_payload->>'target_id')::bigint FROM public.automation_jobs WHERE id = p_job_id
  ) FOR UPDATE;
  IF NOT public.national_support_application_window(p_job_id,p_worker_id) THEN RETURN false; END IF;
  UPDATE public.automation_jobs SET effect_started_at = statement_timestamp(),
    progress_stage = '신청 요청 전송', progress_percent = 70, updated_at = now()
    WHERE id = p_job_id AND worker_id = p_worker_id AND status = 'RUNNING' AND effect_started_at IS NULL;
  RETURN FOUND;
END;
$$;

-- Keep projection and terminal state in one transaction. Historical target
-- values never acquire a live result after an identity or lookup-source edit.
CREATE FUNCTION public.complete_national_support_portal_job(
  p_job_id uuid, p_worker_id text, p_status text, p_result_code text, p_result_payload jsonb,
  p_error_code text, p_error_message text, p_target_id bigint, p_sync_status text,
  p_sync_error_message text, p_effect_confirmed boolean DEFAULT false
) RETURNS public.automation_jobs LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  job public.automation_jobs;
  target public.measurement_target_business;
  current_rep text;
  same_target boolean;
  official_result boolean := coalesce(p_result_code IN ('SUPPORT','NON_SUPPORT'), false);
BEGIN
  SELECT * INTO target FROM public.measurement_target_business WHERE id = p_target_id FOR UPDATE;
  SELECT * INTO job FROM public.automation_jobs WHERE id = p_job_id
    AND job_type = 'NATIONAL_SUPPORT' AND status = 'RUNNING'
    AND worker_id = p_worker_id AND request_payload->>'target_id' = p_target_id::text FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'AUTOMATION_TERMINAL_NOT_OWNED'; END IF;

  same_target := coalesce(target.code = job.request_payload->>'code'
    AND target.year::text = job.request_payload->>'year' AND target.period = job.request_payload->>'period', false);
  IF official_result AND same_target THEN
    SELECT coalesce(nullif(btrim(b.national_support_representative_name), ''),
      nullif(btrim(b.representative_name), ''), btrim(target.representative_name))
    INTO current_rep FROM public.business_info b WHERE b.code = target.code;
    current_rep := coalesce(current_rep, btrim(target.representative_name));
    IF current_rep IS DISTINCT FROM job.request_payload->>'representative'
      OR regexp_replace(coalesce(target.industrial_accident_number,''), '[^0-9]', '', 'g')
        IS DISTINCT FROM regexp_replace(job.request_payload->>'sanjae', '[^0-9]', '', 'g')
      OR regexp_replace(coalesce(target.commencement_number,''), '[^0-9]', '', 'g')
        IS DISTINCT FROM regexp_replace(job.request_payload->>'commencement', '[^0-9]', '', 'g')
    THEN
      official_result := false;
      p_result_code := 'APPLICATION_INFO_CHANGED_SKIP';
      p_result_payload := jsonb_build_object('result_code',p_result_code);
      p_sync_status := '확인대기';
      p_sync_error_message := '조회 중 저장된 원천 정보가 변경되었습니다.';
    END IF;
  END IF;
  IF same_target AND (official_result OR target.national_support_status IS NULL
      OR target.national_support_status NOT IN ('대상','비대상')) THEN
    RETURN public.complete_national_support_automation_job(p_job_id,p_worker_id,p_status,p_result_code,
      p_result_payload,p_error_code,p_error_message,p_target_id,p_sync_status,p_sync_error_message,p_effect_confirmed);
  END IF;
  IF NOT same_target AND official_result THEN
    p_result_code := 'APPLICATION_INFO_CHANGED_SKIP';
    p_result_payload := jsonb_build_object('result_code',p_result_code);
  END IF;
  UPDATE public.automation_jobs SET status = p_status, result_code = p_result_code,
    result_payload = p_result_payload, error_code = p_error_code, error_message = p_error_message,
    progress_percent = 100, progress_stage = p_sync_status, finished_at = now(), updated_at = now(),
    effect_confirmed_at = CASE WHEN p_effect_confirmed THEN now() ELSE effect_confirmed_at END
    WHERE id = job.id RETURNING * INTO job;
  RETURN job;
END;
$$;

CREATE FUNCTION public.record_national_support_portal_outcome(
  p_job_id uuid, p_worker_id text, p_kind text, p_retry_after timestamptz DEFAULT NULL
) RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.automation_jobs WHERE id = p_job_id
      AND job_type = 'NATIONAL_SUPPORT' AND status = 'RUNNING' AND worker_id = p_worker_id) THEN
    RAISE EXCEPTION 'AUTOMATION_TERMINAL_NOT_OWNED';
  END IF;
  UPDATE public.national_support_portal_gate
  SET next_start_at = CASE WHEN p_kind = 'skipped' THEN next_start_at
        ELSE statement_timestamp() + interval '60 seconds' END,
    consecutive_site_failures = CASE WHEN p_kind = 'site_unavailable' THEN consecutive_site_failures + 1
        WHEN p_kind IN ('normal','business') THEN 0 ELSE consecutive_site_failures END,
    paused_reason = coalesce(paused_reason, CASE WHEN p_kind IN ('portal_restricted','local_failure') THEN p_kind
        WHEN p_kind = 'site_unavailable' AND consecutive_site_failures >= 1 THEN p_kind END),
    resume_after = greatest(resume_after,p_retry_after), changed_at = statement_timestamp()
  WHERE singleton;
END;
$$;

CREATE FUNCTION public.resume_national_support_portal(p_actor_id bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  UPDATE public.national_support_portal_gate SET paused_reason = NULL, resume_after = NULL,
    consecutive_site_failures = 0, resumed_by = p_actor_id, changed_at = statement_timestamp()
    WHERE singleton AND paused_reason IS NOT NULL
      AND (resume_after IS NULL OR resume_after <= statement_timestamp());
  IF NOT FOUND THEN RETURN false; END IF;
  -- Send a Realtime wake without changing queue timing or replaying any row.
  UPDATE public.automation_jobs SET progress_stage = progress_stage WHERE id = (
    SELECT id FROM public.automation_jobs WHERE job_type = 'NATIONAL_SUPPORT' AND status = 'PENDING'
    ORDER BY available_at LIMIT 1
  );
  RETURN true;
END;
$$;

CREATE FUNCTION public.recover_national_support_worker()
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.national_support_portal_gate FOR UPDATE;
  -- Lease expiry after a navigation is ambiguous even before an effect marker.
  -- Freeze the interrupted job so the generic lease recoverer cannot replay it.
  UPDATE public.automation_jobs SET
    status = CASE WHEN effect_started_at IS NOT NULL OR request_payload->>'effect_started' = 'true'
      THEN 'CONFIRM_REQUIRED' ELSE 'FAILED' END,
    result_code = CASE WHEN effect_started_at IS NOT NULL OR request_payload->>'effect_started' = 'true'
      THEN 'APPLICATION_UNCERTAIN' END,
    error_code = 'WORKER_LEASE_EXPIRED', error_message = '조회 중 Worker 연결이 종료되었습니다.',
    finished_at = now(), updated_at = now()
    WHERE job_type = 'NATIONAL_SUPPORT' AND status = 'RUNNING'
      AND worker_lease_expires_at <= statement_timestamp() AND portal_started_at IS NOT NULL;
  IF FOUND THEN
    UPDATE public.national_support_portal_gate SET paused_reason = coalesce(paused_reason,'local_failure'),
      changed_at = now() WHERE singleton;
  END IF;
  PERFORM public.reconcile_stale_automation_jobs(ARRAY['NATIONAL_SUPPORT']);
END;
$$;

-- Queue cutover preserves old rows, results, and preexisting uncertainty.
-- Running jobs must reach a terminal state before applying this migration.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.automation_jobs WHERE job_type = 'NATIONAL_SUPPORT'
      AND status IN ('RUNNING','CANCEL_REQUESTED'))
    OR EXISTS (SELECT 1 FROM public.background_jobs WHERE job_type = 'national_support'
      AND status IN ('pending','processing','cancel_requested')) THEN
    RAISE EXCEPTION 'NATIONAL_SUPPORT_CUTOVER_REQUIRES_DRAIN';
  END IF;
END $$;

UPDATE public.automation_jobs SET
  status = CASE WHEN request_payload->>'effect_started' = 'true' OR effect_started_at IS NOT NULL
      OR request_payload->>'mode' = 'final_lookup' THEN 'CONFIRM_REQUIRED' ELSE 'CANCELLED' END,
  result_code = CASE WHEN request_payload->>'effect_started' = 'true' OR effect_started_at IS NOT NULL
      OR request_payload->>'mode' = 'final_lookup' THEN 'APPLICATION_UNCERTAIN' ELSE result_code END,
  progress_stage = '자동 조회 정책 전환 · 수동 확인', finished_at = now(), updated_at = now()
  WHERE job_type = 'NATIONAL_SUPPORT' AND status = 'PENDING'
    AND (request_payload->>'intent' IS DISTINCT FROM 'direct'
      OR (request_payload->>'mode' = 'final_lookup'
        AND request_payload->>'effect_started' IS DISTINCT FROM 'true'));

UPDATE public.measurement_target_business t SET sync_status = '수동확인필요',
  sync_error_message = '이전 신청의 자동 후속 조회가 종료되었습니다. 조회로 결과를 확인해 주세요.'
  WHERE t.sync_status IN ('신청완료대기','조회중','신청중')
    AND EXISTS (SELECT 1 FROM public.automation_jobs j WHERE j.job_type = 'NATIONAL_SUPPORT'
      AND j.status = 'CONFIRM_REQUIRED' AND j.request_payload->>'target_id' = t.id::text
      AND j.request_payload->>'code' = t.code AND j.request_payload->>'year' = t.year::text
      AND j.request_payload->>'period' = t.period);

-- Backfill active saved schedules once. Old daily lookup history has no D-2 marker.
SELECT public.reserve_national_support_d2(t.id)
FROM public.measurement_target_business t
WHERE public.national_support_d2_target_is_eligible(t)
  AND public.national_support_measurement_day(t) > (now() AT TIME ZONE 'Asia/Seoul')::date;

-- Publish only national-support timing changes missed by the existing shared trigger.
CREATE TRIGGER trg_national_support_reschedule_signal
  AFTER UPDATE OF available_at ON public.automation_jobs FOR EACH ROW
  WHEN (NEW.job_type = 'NATIONAL_SUPPORT' AND OLD.available_at IS DISTINCT FROM NEW.available_at
    AND OLD.status IS NOT DISTINCT FROM NEW.status AND OLD.progress_stage IS NOT DISTINCT FROM NEW.progress_stage
    AND OLD.progress_percent IS NOT DISTINCT FROM NEW.progress_percent AND OLD.result_code IS NOT DISTINCT FROM NEW.result_code)
  EXECUTE FUNCTION public.sync_automation_job_signal();

GRANT UPDATE ON public.national_support_portal_gate TO service_role;
REVOKE ALL ON FUNCTION public.national_support_d2_available_at(date,timestamptz),
  public.national_support_measurement_day(public.measurement_target_business),
  public.national_support_d2_target_is_eligible(public.measurement_target_business),
  public.sync_national_support_d2_reservation(), public.reserve_national_support_d2(bigint),
  public.claim_next_national_support_job(text),
  public.enqueue_direct_national_support_job(text,jsonb,bigint),
  public.begin_national_support_lookup(uuid,text,jsonb),
  public.national_support_application_window(uuid,text), public.mark_national_support_effect_started(uuid,text),
  public.complete_national_support_portal_job(uuid,text,text,text,jsonb,text,text,bigint,text,text,boolean),
  public.record_national_support_portal_outcome(uuid,text,text,timestamptz),
  public.resume_national_support_portal(bigint), public.recover_national_support_worker()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_national_support_d2(bigint),
  public.claim_next_national_support_job(text),
  public.enqueue_direct_national_support_job(text,jsonb,bigint),
  public.begin_national_support_lookup(uuid,text,jsonb),
  public.national_support_application_window(uuid,text), public.mark_national_support_effect_started(uuid,text),
  public.complete_national_support_portal_job(uuid,text,text,text,jsonb,text,text,bigint,text,text,boolean),
  public.record_national_support_portal_outcome(uuid,text,text,timestamptz),
  public.resume_national_support_portal(bigint), public.recover_national_support_worker()
  TO service_role;
NOTIFY pgrst, 'reload schema';
