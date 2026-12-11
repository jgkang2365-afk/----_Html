export const CARRYOVER_PERIODS = ["상반기", "상반기(수시)", "하반기", "하반기(수시)"] as const;
export type CarryoverPeriod = (typeof CARRYOVER_PERIODS)[number];

export interface CarryoverSemester {
  year: number;
  period: CarryoverPeriod;
}

export interface CarryoverTarget {
  id: number;
  code: string;
  year: number;
  period: string;
}

export interface CarryoverResult {
  target_id: number;
  result: "eligible" | "carried" | "excluded" | "failed";
  reason: string | null;
}

export function isCarryoverPeriod(value: unknown): value is CarryoverPeriod {
  return CARRYOVER_PERIODS.some(period => period === value);
}

function semesterRank({ year, period }: CarryoverSemester) {
  // A suffix distinguishes the stored period, but never changes its place in time.
  return year * 2 + Number(period.startsWith("하반기"));
}

function currentSemester(now: Date): CarryoverSemester {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return { year: kst.getUTCFullYear(), period: kst.getUTCMonth() < 6 ? "상반기" : "하반기" };
}

export function nextCarryoverSemester(
  source: { year: number; period: string },
  now = new Date(),
): CarryoverSemester {
  const current = semesterRank(currentSemester(now));
  const after = isCarryoverPeriod(source.period)
    ? Math.max(current, semesterRank({ year: source.year, period: source.period }))
    : current;
  return { year: Math.floor((after + 1) / 2), period: after % 2 === 0 ? "하반기" : "상반기" };
}

export function isValidCarryoverDestination(
  destination: CarryoverSemester,
  source?: { year: number; period: string },
  now = new Date(),
) {
  if (destination.year < 1900 || destination.year > 9999 || !Number.isInteger(destination.year)
    || !isCarryoverPeriod(destination.period)) return false;
  if (semesterRank(destination) <= semesterRank(currentSemester(now))) return false;
  return !source || (isCarryoverPeriod(source.period)
    && semesterRank(destination) > semesterRank({ year: source.year, period: source.period }));
}
