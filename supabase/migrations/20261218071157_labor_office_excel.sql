ALTER TABLE public.labor_offices
  ADD COLUMN IF NOT EXISTS phone text,
  ADD COLUMN IF NOT EXISTS fax text,
  ADD COLUMN IF NOT EXISTS excel_effective_from date;

CREATE TABLE public.labor_office_excel_batches (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id uuid NOT NULL UNIQUE,
  effective_on date NOT NULL,
  actor_user_id bigint NOT NULL,
  actor_name text NOT NULL,
  file_name text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  result jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE public.labor_office_excel_entries (
  batch_id bigint NOT NULL REFERENCES public.labor_office_excel_batches(id),
  office_code text NOT NULL REFERENCES public.labor_offices(office_code),
  effective_on date NOT NULL,
  before_data jsonb,
  after_data jsonb NOT NULL,
  PRIMARY KEY (batch_id, office_code)
);

CREATE INDEX labor_office_excel_entries_effective_idx
  ON public.labor_office_excel_entries (office_code, effective_on DESC, batch_id DESC);

ALTER TABLE public.labor_office_excel_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.labor_office_excel_entries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.labor_office_excel_batches, public.labor_office_excel_entries FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.labor_office_excel_batches TO service_role;
GRANT SELECT, INSERT ON public.labor_office_excel_entries TO service_role;

CREATE FUNCTION public.labor_offices_on(p_date date)
RETURNS TABLE (
  office_code text, current_official_name text, current_short_name text,
  jurisdiction_reference text, phone text, fax text, is_active boolean
)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT office.office_code,
    CASE WHEN revision.after_data IS NULL THEN office.current_official_name ELSE revision.after_data->>'current_official_name' END,
    CASE WHEN revision.after_data IS NULL THEN office.current_short_name ELSE revision.after_data->>'current_short_name' END,
    CASE WHEN revision.after_data IS NULL THEN office.jurisdiction_reference ELSE revision.after_data->>'jurisdiction_reference' END,
    CASE WHEN revision.after_data IS NULL THEN office.phone ELSE revision.after_data->>'phone' END,
    CASE WHEN revision.after_data IS NULL THEN office.fax ELSE revision.after_data->>'fax' END,
    CASE WHEN revision.after_data IS NULL THEN office.is_active ELSE (revision.after_data->>'is_active')::boolean END
  FROM public.labor_offices office
  LEFT JOIN LATERAL (
    SELECT entry.after_data
    FROM public.labor_office_excel_entries entry
    WHERE entry.office_code = office.office_code AND entry.effective_on <= p_date
    ORDER BY entry.effective_on DESC, entry.batch_id DESC
    LIMIT 1
  ) revision ON true
  WHERE office.excel_effective_from IS NULL OR office.excel_effective_from <= p_date;
$$;

-- Keep stored jurisdiction names resolvable after a rename while preserving configured aliases.
CREATE FUNCTION public.labor_office_aliases_on(p_date date)
RETURNS TABLE (
  office_code text, business_office_name text, document_office_name text, mapping_note text, is_active boolean
)
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH current_names AS (
    SELECT office.office_code, unnest(ARRAY[office.current_official_name, office.current_short_name]) AS name
    FROM public.labor_offices_on(p_date) office WHERE office.is_active
  ), retired_names AS (
    SELECT DISTINCT entry.office_code, names.old_name AS name
    FROM public.labor_office_excel_entries entry
    CROSS JOIN LATERAL (VALUES
      (entry.before_data->>'current_official_name', entry.after_data->>'current_official_name'),
      (entry.before_data->>'current_short_name', entry.after_data->>'current_short_name')
    ) names(old_name, new_name)
    WHERE entry.effective_on <= p_date AND nullif(btrim(names.old_name), '') IS NOT NULL
      AND names.old_name IS DISTINCT FROM names.new_name
  )
  SELECT alias.office_code, alias.business_office_name, alias.document_office_name, alias.mapping_note, alias.is_active
  FROM public.labor_office_aliases alias WHERE alias.is_active
  UNION ALL
  SELECT office.office_code, office.current_official_name, NULL::text, '현재 관서 마스터에 직접 연결', true
  FROM public.labor_offices_on(p_date) office
  JOIN public.labor_offices base ON base.office_code = office.office_code
  WHERE base.excel_effective_from IS NOT NULL AND office.is_active
    AND NOT EXISTS (SELECT 1 FROM public.labor_office_aliases alias WHERE alias.is_active AND alias.office_code = office.office_code)
  UNION ALL
  SELECT retired.office_code, retired.name, NULL::text, '관서 명칭 변경 이력', true
  FROM retired_names retired
  WHERE NOT EXISTS (SELECT 1 FROM current_names present WHERE btrim(present.name) = btrim(retired.name))
    AND NOT EXISTS (SELECT 1 FROM public.labor_office_aliases alias
                    WHERE alias.is_active AND btrim(alias.business_office_name) = btrim(retired.name));
$$;

CREATE FUNCTION public.labor_office_excel_state(p_date date DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT state || jsonb_build_object('revision', md5(state::text))
  FROM (
    SELECT jsonb_build_object(
      'date', effective_on,
      'offices', (SELECT coalesce(jsonb_agg(to_jsonb(office) ORDER BY office.office_code), '[]'::jsonb)
                  FROM public.labor_offices_on(effective_on) office),
      'aliases', (SELECT coalesce(jsonb_agg(to_jsonb(alias) ORDER BY to_jsonb(alias)::text), '[]'::jsonb)
                  FROM public.labor_office_aliases_on(effective_on) alias)
    ) AS state
    FROM (SELECT coalesce(p_date, (now() AT TIME ZONE 'Asia/Seoul')::date) AS effective_on) dates
  ) snapshot;
$$;

CREATE FUNCTION public.apply_labor_office_excel(
  p_request_id uuid, p_actor_user_id bigint, p_file_name text,
  p_effective_on date, p_revision text, p_changes jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_state jsonb;
  v_command record;
  v_batch_id bigint;
  v_code text;
  v_before jsonb;
  v_actor_name text;
  v_result jsonb;
  v_new_count integer := 0;
BEGIN
  LOCK TABLE public.labor_office_excel_batches IN SHARE ROW EXCLUSIVE MODE;
  SELECT batch.result INTO v_result FROM public.labor_office_excel_batches batch
    WHERE batch.request_id = p_request_id AND batch.actor_user_id = p_actor_user_id;
  IF FOUND THEN RETURN v_result; END IF;

  IF p_effective_on IS NULL OR p_effective_on < (now() AT TIME ZONE 'Asia/Seoul')::date
    OR p_revision IS NULL OR jsonb_typeof(p_changes) IS DISTINCT FROM 'array'
    OR jsonb_array_length(p_changes) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'LABOR_OFFICE_INVALID_CHANGES';
  END IF;

  SELECT name INTO v_actor_name FROM public.users WHERE id = p_actor_user_id AND is_active IS NOT FALSE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'LABOR_OFFICE_INACTIVE_USER'; END IF;

  LOCK TABLE public.labor_offices IN SHARE ROW EXCLUSIVE MODE;
  LOCK TABLE public.labor_office_aliases IN SHARE MODE;
  v_state := public.labor_office_excel_state(p_effective_on);
  IF v_state->>'revision' IS DISTINCT FROM p_revision OR EXISTS (
    SELECT 1 FROM public.labor_office_excel_entries entry
    JOIN jsonb_array_elements(p_changes) change ON change->>'officeCode' = entry.office_code
    WHERE entry.effective_on > p_effective_on
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'LABOR_OFFICE_VERSION_CONFLICT';
  END IF;

  INSERT INTO public.labor_office_excel_batches (request_id, actor_user_id, actor_name, file_name, effective_on)
    VALUES (p_request_id, p_actor_user_id, v_actor_name, p_file_name, p_effective_on) RETURNING id INTO v_batch_id;

  FOR v_command IN SELECT * FROM jsonb_to_recordset(p_changes) AS change("officeCode" text, after jsonb) LOOP
    v_code := v_command."officeCode";
    IF v_code IS NULL THEN
      v_code := 'LO-' || gen_random_uuid()::text;
      INSERT INTO public.labor_offices (office_code, current_official_name, current_short_name, is_active, excel_effective_from)
        VALUES (v_code, v_command.after->>'current_official_name', v_command.after->>'current_short_name', false, p_effective_on);
      v_new_count := v_new_count + 1;
      v_before := NULL;
    ELSE
      SELECT office - 'office_code' INTO STRICT v_before FROM jsonb_array_elements(v_state->'offices') office
        WHERE office->>'office_code' = v_code;
    END IF;

    INSERT INTO public.labor_office_excel_entries (batch_id, office_code, effective_on, before_data, after_data)
      VALUES (v_batch_id, v_code, p_effective_on, v_before, v_command.after);
  END LOOP;

  v_result := jsonb_build_object('effectiveOn', p_effective_on, 'created', v_new_count,
    'updated', jsonb_array_length(p_changes) - v_new_count,
    'scheduled', p_effective_on > (now() AT TIME ZONE 'Asia/Seoul')::date);
  UPDATE public.labor_office_excel_batches SET result = v_result WHERE id = v_batch_id;
  RETURN v_result;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.labor_offices_on(date), public.labor_office_aliases_on(date), public.labor_office_excel_state(date),
  public.apply_labor_office_excel(uuid, bigint, text, date, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.labor_offices_on(date), public.labor_office_aliases_on(date), public.labor_office_excel_state(date),
  public.apply_labor_office_excel(uuid, bigint, text, date, text, jsonb) TO service_role;
