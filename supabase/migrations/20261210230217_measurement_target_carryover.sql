-- A source is retained as history. Its destination is an ordinary active target.
-- Canonical production fields also needed on older local migration replays.
ALTER TABLE public.measurement_target_business
  ADD COLUMN IF NOT EXISTS previous_measurement_date date,
  ADD COLUMN IF NOT EXISTS previous_measurement_period text;

ALTER TABLE public.measurement_target_business
  ADD COLUMN carried_to_year integer,
  ADD COLUMN carried_to_period varchar(10),
  ADD COLUMN carried_from_target_id bigint UNIQUE
    REFERENCES public.measurement_target_business(id) ON DELETE RESTRICT;

ALTER TABLE public.measurement_target_business
  ADD CONSTRAINT measurement_target_carryover_state_check CHECK (
    (carried_to_year IS NULL AND carried_to_period IS NULL)
    OR (is_registered IS NOT DISTINCT FROM '이월'
      AND carried_to_year IS NOT NULL AND carried_to_period IN ('상반기', '상반기(수시)', '하반기', '하반기(수시)')
      AND period IN ('상반기', '상반기(수시)', '하반기', '하반기(수시)')
      AND carried_to_period IS NOT NULL
      AND (carried_to_year, left(carried_to_period, 3) = '하반기')
        > (year, left(period, 3) = '하반기'))
  ),
  ADD CONSTRAINT measurement_target_carryover_destination_fkey
    FOREIGN KEY (code, carried_to_year, carried_to_period)
    REFERENCES public.measurement_target_business(code, year, period) ON DELETE RESTRICT;

CREATE INDEX measurement_target_carryover_destination_idx
  ON public.measurement_target_business(code, carried_to_year, carried_to_period)
  WHERE carried_to_year IS NOT NULL;

CREATE FUNCTION public.protect_measurement_target_carryover()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  -- Unlinked historical labels may already exist in imported data.
  IF TG_OP <> 'INSERT' AND OLD.is_registered = '이월' THEN
    RAISE EXCEPTION '이월된 원본 사업장의 변경 또는 삭제는 허용되지 않습니다.' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.is_registered = '이월' AND NEW.carried_to_year IS NULL THEN
    RAISE EXCEPTION '목적 주기 없이 이월 상태를 저장할 수 없습니다.' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.carried_from_target_id IS NOT NULL
     AND NEW.carried_from_target_id IS DISTINCT FROM OLD.carried_from_target_id THEN
    RAISE EXCEPTION '이월 연결을 변경할 수 없습니다.' USING ERRCODE = '23514';
  END IF;
  IF current_user NOT IN ('postgres', 'service_role') AND
     (NEW.carried_to_year IS NOT NULL OR
      (TG_OP = 'INSERT' AND NEW.carried_from_target_id IS NOT NULL) OR
      (TG_OP = 'UPDATE' AND NEW.carried_from_target_id IS DISTINCT FROM OLD.carried_from_target_id)) THEN
    RAISE EXCEPTION '이월은 이월 API에서만 처리할 수 있습니다.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER protect_measurement_target_carryover
  BEFORE INSERT OR UPDATE OR DELETE ON public.measurement_target_business
  FOR EACH ROW EXECUTE FUNCTION public.protect_measurement_target_carryover();

-- Match the locks taken by carryover so journal registration cannot win after
-- the source was checked. Previously registered journals remain readable.
CREATE FUNCTION public.guard_journal_carryover_source()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  is_carried boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND
     (NEW.code, NEW.measurement_year, NEW.measurement_period) IS NOT DISTINCT FROM
     (OLD.code, OLD.measurement_year, OLD.measurement_period) THEN RETURN NEW; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    jsonb_build_array(NEW.code, NEW.measurement_year, NEW.measurement_period)::text, 61211));
  SELECT t.is_registered = '이월' INTO is_carried
  FROM public.measurement_target_business t
  WHERE (t.code, t.year, t.period) = (NEW.code, NEW.measurement_year, NEW.measurement_period)
  FOR SHARE;
  IF is_carried THEN
    RAISE EXCEPTION '이월된 원본 주기에는 측정일지를 등록할 수 없습니다.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER guard_journal_carryover_source
  BEFORE INSERT OR UPDATE OF code, measurement_year, measurement_period ON public.measurement_journal
  FOR EACH ROW EXECUTE FUNCTION public.guard_journal_carryover_source();

CREATE FUNCTION public.carry_measurement_targets(
  p_targets jsonb, p_year integer, p_period text, p_apply boolean
) RETURNS TABLE(target_id bigint, result text, reason text)
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  entry record;
  source public.measurement_target_business;
  locked_job uuid;
  today date := (statement_timestamp() AT TIME ZONE 'Asia/Seoul')::date;
  source_rank integer;
  destination_rank integer;
  current_rank integer := extract(year FROM today)::integer * 2
    + CASE WHEN extract(month FROM today) > 6 THEN 1 ELSE 0 END;
BEGIN
  IF p_year IS NULL OR p_year NOT BETWEEN 1900 AND 9999 OR p_period IS NULL
     OR p_period NOT IN ('상반기','상반기(수시)','하반기','하반기(수시)') OR p_apply IS NULL
     OR p_targets IS NULL OR jsonb_typeof(p_targets) <> 'array' THEN
    RAISE EXCEPTION '이월 대상과 목적 주기를 확인해 주세요.' USING ERRCODE = '22023';
  END IF;
  -- Only chronological ordering uses the half-year prefix. All identities,
  -- locks and destination lookups use the complete stored period.
  destination_rank := p_year * 2 + (left(p_period, 3) = '하반기')::integer;
  IF destination_rank <= current_rank THEN
    RAISE EXCEPTION '목적 주기는 현재 반기보다 이후여야 합니다.' USING ERRCODE = '22023';
  END IF;

  FOR entry IN SELECT * FROM jsonb_to_recordset(p_targets)
    AS e(id bigint, code text, year integer, period text) ORDER BY e.id
  LOOP
    target_id := entry.id;
    result := 'excluded';
    reason := NULL;
    BEGIN
      IF p_apply THEN
        PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
          jsonb_build_array(entry.code, p_year, p_period)::text, 61211));
        SELECT * INTO source FROM public.measurement_target_business WHERE id = entry.id FOR UPDATE;
      ELSE
        SELECT * INTO source FROM public.measurement_target_business WHERE id = entry.id;
      END IF;
      IF NOT FOUND OR (source.code::text, source.year, source.period::text) IS DISTINCT FROM
         (entry.code, entry.year, entry.period) THEN
        reason := '사업장 정보가 변경되었거나 존재하지 않습니다.';
        RETURN NEXT;
        CONTINUE;
      END IF;

      IF p_apply AND (source.carried_to_year, source.carried_to_period::text) = (p_year, p_period) THEN
        result := 'carried';
        reason := '같은 목적 주기로 이미 이월되었습니다.';
        RETURN NEXT;
        CONTINUE;
      END IF;

      IF p_apply THEN
        -- A pending D-2 reservation can be cancelled by the existing target
        -- update trigger. Lock it before checking for a worker claim.
        FOR locked_job IN SELECT j.id FROM public.automation_jobs j
          WHERE (j.job_type = 'NATIONAL_SUPPORT' AND
            (j.request_payload->>'target_id' = source.id::text OR j.target_key = 'national-support:' || source.id::text))
             OR (j.job_type = 'DOCUMENT_GENERATION' AND j.target_key = 'document:' || source.id::text)
          ORDER BY j.id FOR UPDATE
        LOOP
          NULL;
        END LOOP;
      END IF;

      source_rank := source.year * 2 + (left(source.period, 3) = '하반기')::integer;
      reason := CASE
        WHEN source.period NOT IN ('상반기','상반기(수시)','하반기','하반기(수시)')
          THEN '상·하반기 정기 또는 수시 사업장만 이월할 수 있습니다.'
        WHEN destination_rank <= source_rank THEN '목적 주기는 원본 반기보다 이후여야 합니다.'
        WHEN source.is_registered = '이월' THEN '이미 이월된 사업장입니다.'
        WHEN nullif(btrim(source.code),'') IS NULL THEN '사업장 코드가 없습니다.'
        WHEN EXISTS (
          SELECT 1 FROM public.measurement_journal j
          WHERE j.code = source.code AND j.measurement_year = source.year AND j.measurement_period = source.period
        ) THEN '원본 주기에 등록된 측정일지가 있습니다.'
        WHEN btrim(source.is_registered) IN ('거래종료','거래 종료','종료')
          OR btrim(source.management_status) IN ('transaction_ended','거래종료','거래 종료','종료')
          THEN '거래종료 사업장입니다.'
        WHEN coalesce(nullif(btrim(source.is_registered),''),'미실시') NOT IN ('미실시','미확정','대기')
          THEN '미실시 상태가 아닙니다.'
        WHEN EXISTS (SELECT 1 FROM public.measurement_target_business t
          WHERE t.code = source.code AND t.year = p_year AND t.period = p_period)
          THEN '목적 주기에 동일 사업장 코드가 이미 등록되어 있습니다.'
        WHEN EXISTS (SELECT 1 FROM public.measurement_journal j
          WHERE j.code = source.code AND j.measurement_year = p_year AND j.measurement_period = p_period)
          THEN '목적 주기에 등록된 측정일지가 있습니다.'
        WHEN nullif(btrim(source.measurement_date),'') IS NOT NULL
          OR source.measurement_end_date IS NOT NULL
          OR (source.daily_staff IS NOT NULL AND source.daily_staff NOT IN ('null'::jsonb, '[]'::jsonb))
          OR nullif(btrim(to_jsonb(source)->>'google_event_id'),'') IS NOT NULL
          THEN '원본 주기에 저장된 측정 일정이 있습니다.'
        WHEN EXISTS (SELECT 1 FROM public.preliminary_survey s
          WHERE s.code = source.code AND s.year = source.year AND s.period = source.period
            AND (s.google_event_id IS NOT NULL OR s.measurement_date >= today))
          OR EXISTS (SELECT 1 FROM public.preliminary_survey_v2_plans s
            WHERE s.measurement_target_business_id = source.id AND
              (s.recommended_date >= today OR s.source_measurement_date >= today))
          THEN '원본 주기에 진행 중인 예비조사 일정 또는 캘린더 연결이 있습니다.'
        WHEN source.sync_status IN ('신청중','조회중','신청완료대기','수동확인필요','확인대기','비대상대기')
          OR public.national_support_has_application_history(source)
          THEN '건강디딤돌 신청·확정·공단 처리 이력이 있어 확인이 필요합니다.'
        WHEN EXISTS (SELECT 1 FROM public.automation_jobs j
          WHERE ((j.job_type = 'NATIONAL_SUPPORT' AND
             (j.target_key = 'national-support:' || source.id::text OR j.request_payload->>'target_id' = source.id::text))
             OR (j.job_type = 'DOCUMENT_GENERATION' AND j.target_key = 'document:' || source.id::text))
            AND j.status IN ('PENDING','RUNNING','CANCEL_REQUESTED','CONFIRM_REQUIRED')
            AND NOT (j.status = 'PENDING' AND j.job_type = 'NATIONAL_SUPPORT'
              AND j.request_payload->>'schedule' IS NOT DISTINCT FROM 'd2'
              AND j.portal_started_at IS NULL AND j.effect_started_at IS NULL))
          THEN '진행 중인 자동화 작업이 있습니다.'
      END;

      IF reason IS NULL AND NOT p_apply THEN
        result := 'eligible';
      ELSIF reason IS NULL THEN
        INSERT INTO public.measurement_target_business (
          code, year, period, business_name, business_number, total_employees, address,
          office_jurisdiction, business_category, business_type, process_changed,
          preliminary_survey_rule_type, requires_field_preliminary_survey, representative_name, industrial_accident_number, commencement_number,
          phone, fax, invoice_email, manager_name, manager_mobile, manager_phone, manager_email,
          plan_manager, measurer_id, management_status, notes, future_measurement_period,
          previous_measurement_date, previous_measurement_period, is_registered,
          national_support_status, sync_status, document_generation_enabled, carried_from_target_id
        ) VALUES (
          source.code, p_year, p_period, source.business_name, source.business_number, source.total_employees, source.address,
          source.office_jurisdiction, source.business_category, source.business_type, source.process_changed,
          source.preliminary_survey_rule_type, source.requires_field_preliminary_survey, source.representative_name, source.industrial_accident_number, source.commencement_number,
          source.phone, source.fax, source.invoice_email, source.manager_name, source.manager_mobile, source.manager_phone, source.manager_email,
          source.plan_manager, source.measurer_id, source.management_status, source.notes, source.future_measurement_period,
          source.previous_measurement_date, source.previous_measurement_period, '미실시',
          CASE WHEN p_period IN ('상반기(수시)','하반기(수시)') THEN '비대상' ELSE NULL END,
          CASE WHEN p_period IN ('상반기(수시)','하반기(수시)') THEN '성공' ELSE '대기' END,
          false, source.id
        )
        ON CONFLICT (code, year, period) DO NOTHING;
        IF FOUND THEN
          UPDATE public.measurement_target_business
          SET is_registered = '이월', carried_to_year = p_year, carried_to_period = p_period,
              document_generation_enabled = false
          WHERE id = source.id;
          -- The existing D-2 reservation trigger cancels pending, unstarted reservations.
          result := 'carried';
        ELSE
          reason := '목적 주기에 동일 사업장 코드가 이미 등록되어 있습니다.';
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- This subtransaction rolls back both source and destination for this
      -- business. Expected exclusions keep their own message above.
      RAISE LOG 'carry_measurement_targets failed on target % (%)', target_id, SQLSTATE;
      result := 'failed';
      reason := '이월 저장에 실패했습니다. 현재 목록을 갱신한 뒤 다시 확인해 주세요.';
    END;
    RETURN NEXT;
  END LOOP;
END
$$;

REVOKE ALL ON FUNCTION public.carry_measurement_targets(jsonb, integer, text, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.carry_measurement_targets(jsonb, integer, text, boolean) TO service_role;
REVOKE ALL ON FUNCTION public.protect_measurement_target_carryover(), public.guard_journal_carryover_source()
  FROM PUBLIC, anon, authenticated;

-- A regeneration request can start before a carryover commits. The conflict
-- predicate is evaluated against the row that actually wins the insert race.
CREATE FUNCTION public.write_generated_measurement_target_plans(p_plans jsonb)
RETURNS SETOF public.measurement_target_business
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  INSERT INTO public.measurement_target_business AS existing (
    code, year, period, business_name, business_number, total_employees, address, office_jurisdiction,
    plan_manager, measurement_date, measurement_end_date, national_support_status,
    manager_name, manager_mobile, manager_phone, previous_measurement_date, previous_measurement_period,
    future_measurement_period, is_registered
  )
  SELECT
    plan.code, plan.year, plan.period, plan.business_name, plan.business_number, plan.total_employees,
    plan.address, plan.office_jurisdiction, plan.plan_manager, plan.measurement_date, plan.measurement_end_date,
    plan.national_support_status, plan.manager_name, plan.manager_mobile, plan.manager_phone,
    plan.previous_measurement_date, plan.previous_measurement_period, plan.future_measurement_period,
    plan.is_registered
  FROM jsonb_populate_recordset(NULL::public.measurement_target_business, p_plans) plan
  ORDER BY plan.code
  ON CONFLICT (code, year, period) DO UPDATE SET
    business_name = excluded.business_name,
    business_number = excluded.business_number,
    total_employees = excluded.total_employees,
    address = excluded.address,
    office_jurisdiction = excluded.office_jurisdiction,
    plan_manager = excluded.plan_manager,
    -- Preserve current-period scheduling and support on regeneration.
    measurement_date = coalesce(nullif(existing.measurement_date, ''), excluded.measurement_date),
    measurement_end_date = coalesce(existing.measurement_end_date, excluded.measurement_end_date),
    national_support_status = existing.national_support_status,
    manager_name = excluded.manager_name,
    manager_mobile = excluded.manager_mobile,
    manager_phone = excluded.manager_phone,
    previous_measurement_date = excluded.previous_measurement_date,
    previous_measurement_period = excluded.previous_measurement_period,
    future_measurement_period = excluded.future_measurement_period,
    is_registered = CASE
      WHEN existing.is_registered IN ('거래종료', '거래 종료', '종료') THEN existing.is_registered
      WHEN excluded.is_registered = '실시' THEN excluded.is_registered
      ELSE coalesce(existing.is_registered, excluded.is_registered) END
  WHERE existing.is_registered IS DISTINCT FROM '이월' AND existing.carried_from_target_id IS NULL
  RETURNING existing.*;
$$;

REVOKE ALL ON FUNCTION public.write_generated_measurement_target_plans(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.write_generated_measurement_target_plans(jsonb) TO service_role;
