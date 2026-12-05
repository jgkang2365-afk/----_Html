-- Resolve person-view plans from all three date sources, including new-only actual days.
CREATE INDEX IF NOT EXISTS idx_prelim_person_daily_staff_dates
  ON public.measurement_target_business USING gin (daily_staff jsonb_path_ops);
CREATE INDEX IF NOT EXISTS idx_prelim_person_target_measurement_date
  ON public.measurement_target_business (measurement_date);
CREATE INDEX IF NOT EXISTS idx_prelim_person_plan_recommended_date
  ON public.preliminary_survey_v2_plans (recommended_date);
CREATE INDEX IF NOT EXISTS idx_prelim_person_assignment_date
  ON public.preliminary_survey_v2_measurement_assignments (measurement_date, plan_id);

CREATE OR REPLACE FUNCTION public.preliminary_survey_v2_person_candidate_plan_ids(
  p_start_date date, p_end_date date, p_after_id uuid DEFAULT NULL, p_limit integer DEFAULT 500
) RETURNS TABLE(plan_id uuid) LANGUAGE sql STABLE SECURITY INVOKER
SET search_path TO '' AS $candidates$
  WITH dates AS (
    SELECT day::date AS measurement_date
    FROM generate_series(p_start_date, p_end_date, interval '1 day') day
  ), candidate AS (
    SELECT plan.id AS plan_id FROM public.preliminary_survey_v2_plans plan
      WHERE plan.recommended_date BETWEEN p_start_date AND p_end_date
    UNION
    SELECT assignment.plan_id FROM public.preliminary_survey_v2_measurement_assignments assignment
      WHERE assignment.measurement_date BETWEEN p_start_date AND p_end_date
    UNION
    SELECT plan.id FROM public.measurement_target_business target
      JOIN public.preliminary_survey_v2_plans plan ON plan.measurement_target_business_id = target.id
      WHERE target.measurement_date BETWEEN p_start_date::text AND p_end_date::text
        AND (jsonb_typeof(target.daily_staff) IS DISTINCT FROM 'array'
          OR target.daily_staff = '[]'::jsonb)
    UNION
    SELECT plan.id FROM dates day
      JOIN public.measurement_target_business target
        ON target.daily_staff @> jsonb_build_array(jsonb_build_object('date', day.measurement_date::text))
      JOIN public.preliminary_survey_v2_plans plan ON plan.measurement_target_business_id = target.id
  )
  SELECT candidate.plan_id FROM candidate
  WHERE p_after_id IS NULL OR candidate.plan_id > p_after_id
  ORDER BY candidate.plan_id
  LIMIT LEAST(GREATEST(p_limit, 1), 500);
$candidates$;
REVOKE ALL ON FUNCTION public.preliminary_survey_v2_person_candidate_plan_ids(date,date,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.preliminary_survey_v2_person_candidate_plan_ids(date,date,uuid,integer) TO authenticated, service_role;
