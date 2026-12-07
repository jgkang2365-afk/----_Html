-- Preserve the explicit clear and any confirmed value hidden by a manual override.
ALTER TABLE public.measurement_target_business ADD COLUMN national_support_manual_reset_at timestamptz;
ALTER TABLE public.national_support_application ADD COLUMN manual_previous_confirmed_status text
  CHECK (manual_previous_confirmed_status IN ('대상','비대상'));

CREATE FUNCTION public.national_support_confirmed_value(p_value text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE btrim(p_value)
    WHEN 'SUPPORT' THEN '대상' WHEN '대상' THEN '대상' WHEN '지원' THEN '대상' WHEN '지원대상' THEN '대상'
    WHEN 'NON_SUPPORT' THEN '비대상' WHEN '비대상' THEN '비대상' WHEN '미지원' THEN '비대상'
    END
$$;

CREATE OR REPLACE FUNCTION public.sync_manual_national_support_application()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.sync_status = '수동확정' AND NEW.national_support_status IN ('대상','비대상') THEN
    INSERT INTO public.national_support_application AS existing
      (code,year,period,national_support_status,status_source)
    VALUES (NEW.code,NEW.year,NEW.period,NEW.national_support_status,'manual_internal')
    ON CONFLICT (code,year,period) DO UPDATE SET
      manual_previous_confirmed_status = CASE WHEN existing.status_source = 'confirmed_result'
        THEN existing.national_support_status ELSE existing.manual_previous_confirmed_status END,
      national_support_status = EXCLUDED.national_support_status,
      status_source = EXCLUDED.status_source,
      updated_at = now();
  END IF;
  RETURN NEW;
END
$$;

-- Canonical evidence for both direct and scheduled application guards.
CREATE FUNCTION public.national_support_has_application_history(target public.measurement_target_business)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.national_support_application a
      WHERE a.code = target.code AND a.year = target.year AND a.period = target.period
        AND (a.national_support_status IN ('대상','비대상') OR a.status_source = 'confirmed_result'
          OR a.manual_previous_confirmed_status IS NOT NULL
          OR nullif(btrim(a.result),'') IS NOT NULL OR nullif(btrim(a.application_status),'') IS NOT NULL))
    OR EXISTS (SELECT 1 FROM public.automation_jobs j WHERE j.job_type = 'NATIONAL_SUPPORT'
      AND j.request_payload->>'code' = target.code AND j.request_payload->>'year' = target.year::text
      AND j.request_payload->>'period' = target.period
      AND (j.status = 'CONFIRM_REQUIRED' OR j.result_code IN ('APPLIED_WAITING_RESULT','ALREADY_APPLIED')
        OR (j.status = 'COMPLETED' AND j.result_code IN ('SUPPORT','NON_SUPPORT'))
        OR j.effect_started_at IS NOT NULL OR j.effect_confirmed_at IS NOT NULL
        OR j.request_payload->>'effect_started' = 'true'));
$$;

CREATE OR REPLACE FUNCTION public.national_support_d2_target_is_eligible(target public.measurement_target_business)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce(target.is_registered IN ('미실시','실시'), false)
    AND target.code IS NOT NULL AND target.year IS NOT NULL AND target.period IS NOT NULL
    AND target.period NOT LIKE '%(수시)%'
    AND target.national_support_status IS DISTINCT FROM '대상'
    AND target.national_support_status IS DISTINCT FROM '비대상'
    AND coalesce(target.sync_status,'') NOT IN ('신청완료대기','수동확인필요')
    AND NOT EXISTS (SELECT 1 FROM public.measurement_journal j
      WHERE j.code = target.code AND j.measurement_year = target.year AND j.measurement_period = target.period)
    AND NOT public.national_support_has_application_history(target);
$$;

-- Keep old master/import projections from reintroducing a cleared value.
-- An exact official record (written first by the import) or completion from
-- the current portal result (written first by the Worker RPC) can supersede it.
CREATE FUNCTION public.guard_cleared_national_support_projection()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF OLD.national_support_manual_reset_at IS NULL THEN RETURN NEW; END IF;
  IF (NEW.code,NEW.year,NEW.period) IS DISTINCT FROM (OLD.code,OLD.year,OLD.period) THEN
    NEW.national_support_manual_reset_at := NULL;
    RETURN NEW;
  END IF;
  IF NEW.national_support_manual_reset_at IS DISTINCT FROM OLD.national_support_manual_reset_at
    OR NEW.national_support_status IS NOT DISTINCT FROM OLD.national_support_status
    OR NEW.period LIKE '%(수시)%' THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM public.national_support_application a
      WHERE a.code = NEW.code AND a.year = NEW.year AND a.period = NEW.period
      AND a.updated_at > OLD.national_support_manual_reset_at
      AND (CASE WHEN a.status_source = 'confirmed_result' THEN a.national_support_status
                WHEN a.status_source IS NULL THEN public.national_support_confirmed_value(a.result) END)
        = NEW.national_support_status)
    OR EXISTS (SELECT 1 FROM public.automation_jobs j WHERE j.job_type = 'NATIONAL_SUPPORT'
      AND j.status = 'COMPLETED' AND j.portal_started_at >= OLD.national_support_manual_reset_at
      AND j.request_payload->>'target_id' = NEW.id::text
      AND j.request_payload->>'code' = NEW.code AND j.request_payload->>'year' = NEW.year::text
      AND j.request_payload->>'period' = NEW.period
      AND public.national_support_confirmed_value(j.result_code) = NEW.national_support_status) THEN
    RETURN NEW;
  END IF;
  NEW.national_support_status := OLD.national_support_status;
  NEW.sync_status := OLD.sync_status;
  NEW.sync_error_message := OLD.sync_error_message;
  RETURN NEW;
END
$$;

CREATE TRIGGER guard_cleared_national_support_projection
BEFORE UPDATE OF code,year,period,national_support_status ON public.measurement_target_business
FOR EACH ROW EXECUTE FUNCTION public.guard_cleared_national_support_projection();

DROP FUNCTION public.set_manual_national_support_status(bigint,text);
CREATE FUNCTION public.set_manual_national_support_status(
  p_target_id bigint, p_status text, p_code text, p_year integer, p_period text
) RETURNS public.measurement_target_business
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  target public.measurement_target_business;
  application public.national_support_application;
  official_status text;
  next_sync text;
  current_rep text;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('대상','비대상','RESET')
    OR p_target_id IS NULL OR nullif(btrim(p_code),'') IS NULL
    OR p_year IS NULL OR nullif(btrim(p_period),'') IS NULL THEN
    RAISE EXCEPTION 'NATIONAL_SUPPORT_MANUAL_STATUS_INVALID';
  END IF;
  SELECT * INTO target FROM public.measurement_target_business WHERE id = p_target_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NATIONAL_SUPPORT_TARGET_NOT_FOUND'; END IF;
  IF (target.code,target.year,target.period) IS DISTINCT FROM (p_code,p_year,p_period) THEN
    RAISE EXCEPTION 'NATIONAL_SUPPORT_TARGET_KEY_MISMATCH';
  END IF;
  IF target.period LIKE '%(수시)%' THEN
    IF p_status <> '비대상' THEN RAISE EXCEPTION 'NATIONAL_SUPPORT_MANUAL_AD_HOC'; END IF;
    RETURN target;
  END IF;

  -- Use the same target -> portal gate ordering as the lookup-start RPC.
  PERFORM 1 FROM public.national_support_portal_gate FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.automation_jobs j WHERE j.job_type = 'NATIONAL_SUPPORT'
      AND j.request_payload->>'code' = p_code AND j.request_payload->>'year' = p_year::text
      AND j.request_payload->>'period' = p_period
      AND (j.status IN ('RUNNING','CANCEL_REQUESTED')
        OR (j.status = 'PENDING' AND j.request_payload->>'schedule' IS DISTINCT FROM 'd2'))) THEN
    RAISE EXCEPTION 'NATIONAL_SUPPORT_MANUAL_JOB_ACTIVE';
  END IF;

  IF p_status <> 'RESET' THEN
    UPDATE public.measurement_target_business SET national_support_status = p_status, national_support_manual_reset_at = NULL,
      sync_status = '수동확정', sync_error_message = NULL, updated_at = now()
      WHERE id = target.id RETURNING * INTO target;
    RETURN target;
  END IF;

  SELECT * INTO application FROM public.national_support_application
    WHERE code = p_code AND year = p_year AND period = p_period FOR UPDATE;
  official_status := coalesce(
    CASE WHEN application.status_source = 'manual_internal' THEN application.manual_previous_confirmed_status
         ELSE application.national_support_status END,
    public.national_support_confirmed_value(application.result),
    CASE WHEN application.application_status = '신청취소' THEN '비대상' END
  );

  -- A recorded result from a legacy Worker may have lost its projection.
  IF official_status IS NULL THEN
    SELECT public.national_support_confirmed_value(j.result_code) INTO official_status
      FROM public.automation_jobs j
      WHERE j.job_type = 'NATIONAL_SUPPORT' AND j.status = 'COMPLETED'
        AND j.request_payload->>'code' = p_code AND j.request_payload->>'year' = p_year::text
        AND j.request_payload->>'period' = p_period AND j.result_code IN ('SUPPORT','NON_SUPPORT')
      ORDER BY j.finished_at DESC NULLS LAST, j.created_at DESC LIMIT 1;
  END IF;

  IF application.status_source = 'manual_internal' THEN
    UPDATE public.national_support_application SET
      national_support_status = official_status, manual_previous_confirmed_status = NULL,
      status_source = CASE WHEN official_status IS NOT NULL OR nullif(btrim(application.result),'') IS NOT NULL
        OR nullif(btrim(application.application_status),'') IS NOT NULL THEN 'confirmed_result' END,
      updated_at = now()
      WHERE id = application.id;
  END IF;

  SELECT CASE
    WHEN target.sync_status = '수동확인필요' OR coalesce(bool_or(j.status = 'CONFIRM_REQUIRED' OR
      ((j.effect_started_at IS NOT NULL OR j.request_payload->>'effect_started' = 'true')
        AND j.effect_confirmed_at IS NULL)),false) THEN '수동확인필요'
    WHEN target.sync_status = '신청완료대기' OR coalesce(bool_or(j.result_code = 'APPLIED_WAITING_RESULT' OR j.effect_confirmed_at IS NOT NULL),false) THEN '신청완료대기'
    WHEN coalesce(bool_or(j.result_code = 'ALREADY_APPLIED'),false) THEN '확인대기'
  END INTO next_sync FROM public.automation_jobs j
  WHERE j.job_type = 'NATIONAL_SUPPORT' AND j.request_payload->>'code' = p_code
    AND j.request_payload->>'year' = p_year::text AND j.request_payload->>'period' = p_period;

  IF next_sync IS NULL AND (nullif(btrim(application.result),'') IS NOT NULL OR
      nullif(btrim(application.application_status),'') IS NOT NULL) THEN next_sync := '확인대기'; END IF;
  IF next_sync IS NULL AND EXISTS (SELECT 1 FROM public.measurement_journal j
    WHERE j.code = p_code AND j.measurement_year = p_year AND j.measurement_period = p_period)
    THEN next_sync := '일지 등록 · 제외'; END IF;
  IF next_sync IS NULL THEN
    SELECT coalesce(nullif(btrim(b.national_support_representative_name),''),
      nullif(btrim(b.representative_name),''),nullif(btrim(target.representative_name),''))
      INTO current_rep FROM public.business_info b WHERE b.code = p_code;
    current_rep := coalesce(current_rep,nullif(btrim(target.representative_name),''));
    next_sync := CASE WHEN current_rep IS NOT NULL
      AND length(regexp_replace(coalesce(target.industrial_accident_number,''),'[^0-9]','','g')) = 11
      AND length(regexp_replace(coalesce(target.commencement_number,''),'[^0-9]','','g')) = 11
      THEN '조회대기' ELSE '정보부족' END;
  END IF;

  -- Updating the target last lets its existing reservation trigger see both
  -- corrected sources in one transaction.
  UPDATE public.measurement_target_business SET
    national_support_status = NULL, national_support_manual_reset_at = clock_timestamp(),
    sync_status = next_sync, sync_error_message = NULL, updated_at = now()
    WHERE id = target.id RETURNING * INTO target;
  RETURN target;
END
$$;

CREATE OR REPLACE FUNCTION public.enqueue_direct_national_support_job(
  p_key text, p_payload jsonb, p_requested_by bigint
) RETURNS public.automation_jobs LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  gate public.national_support_portal_gate;
  queued public.automation_jobs;
  target public.measurement_target_business;
  lookup_only_reason text;
  lane text := 'national-support:' || (p_payload->>'target_id');
BEGIN
  SELECT * INTO target FROM public.measurement_target_business WHERE id = (p_payload->>'target_id')::bigint FOR UPDATE;
  IF NOT FOUND OR (target.code,target.year,target.period) IS DISTINCT FROM
      (p_payload->>'code',(p_payload->>'year')::integer,p_payload->>'period') THEN
    RAISE EXCEPTION 'NATIONAL_SUPPORT_TARGET_KEY_MISMATCH';
  END IF;
  IF target.national_support_status IN ('대상','비대상') THEN
    RAISE EXCEPTION 'NATIONAL_SUPPORT_CONFIRMED_SKIP';
  END IF;
  IF target.is_registered IS NULL OR target.is_registered NOT IN ('미실시','실시') OR target.period LIKE '%(수시)%' THEN
    RAISE EXCEPTION 'NATIONAL_SUPPORT_TARGET_STATUS_SKIP';
  END IF;
  SELECT * INTO STRICT gate FROM public.national_support_portal_gate FOR UPDATE;
  IF gate.paused_reason IS NOT NULL THEN RAISE EXCEPTION 'NATIONAL_SUPPORT_PORTAL_PAUSED'; END IF;
  IF p_payload->>'intent' IS DISTINCT FROM 'direct' OR
     coalesce(p_payload->>'mode','') NOT IN ('lookup_only','apply_if_missing') THEN
    RAISE EXCEPTION 'NATIONAL_SUPPORT_DIRECT_REQUEST_INVALID';
  END IF;

  IF p_payload->>'mode' = 'apply_if_missing' THEN
    IF EXISTS (SELECT 1 FROM public.measurement_journal j
      WHERE j.code = target.code AND j.measurement_year = target.year AND j.measurement_period = target.period) THEN
      lookup_only_reason := 'JOURNAL_REGISTERED';
    ELSIF target.sync_status IN ('신청완료대기','수동확인필요')
      OR public.national_support_has_application_history(target) THEN
      lookup_only_reason := 'APPLICATION_HISTORY';
    END IF;
    IF lookup_only_reason IS NOT NULL THEN
      p_payload := p_payload || jsonb_build_object('mode','lookup_only','lookup_only_reason',lookup_only_reason);
    END IF;
  END IF;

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
CREATE OR REPLACE FUNCTION public.begin_national_support_lookup(p_job_id uuid, p_worker_id text, p_payload jsonb)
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
    IF target.national_support_status IN ('대상','비대상') THEN RETURN false; END IF;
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

REVOKE ALL ON FUNCTION public.national_support_confirmed_value(text),
  public.guard_cleared_national_support_projection(),
  public.national_support_has_application_history(public.measurement_target_business),
  public.set_manual_national_support_status(bigint,text,text,integer,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.national_support_confirmed_value(text),
  public.national_support_has_application_history(public.measurement_target_business),
  public.set_manual_national_support_status(bigint,text,text,integer,text) TO service_role;
NOTIFY pgrst, 'reload schema';
