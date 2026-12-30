ALTER TABLE public.measurement_journal
  ADD COLUMN IF NOT EXISTS unpaid_manager_name varchar(100),
  ADD COLUMN IF NOT EXISTS unpaid_manager_mobile varchar(20);

COMMENT ON COLUMN public.measurement_journal.unpaid_manager_name IS '일지별 미수담당자';
COMMENT ON COLUMN public.measurement_journal.unpaid_manager_mobile IS '일지별 미수담당 연락처';

NOTIFY pgrst, 'reload schema';
