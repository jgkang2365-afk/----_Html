/** Calendar의 기존 공개 API를 공통 측정 참여자 표시 contract에 연결한다. */
export {
  MEASUREMENT_PARTICIPANT_PRIORITY as CALENDAR_MEASUREMENT_PARTICIPANT_PRIORITY,
  orderMeasurementParticipants as orderCalendarMeasurementParticipants,
  resolveLeadMeasurementParticipant as resolveCalendarLeadParticipant,
  formatMeasurementParticipants as formatCalendarMeasurementParticipants,
} from "@/lib/business/measurement-participant-display";

type ManagerReference = {
  manager_name: string | null;
  manager_position: string | null;
};

export function formatCalendarBusinessManager(
  targetName: string | null | undefined,
  master: ManagerReference | null,
  journal: ManagerReference | null,
) {
  const name = targetName?.trim();
  if (!name) return "미지정";

  // 측정대상에 직접 저장한 담당자와 다른 사람의 직위는 사용하지 않는다.
  for (const reference of [master, journal]) {
    if (reference?.manager_name?.trim() !== name) continue;
    const position = reference.manager_position?.trim();
    if (!position) continue;
    if (name.endsWith(position) || name.endsWith(`(${position})`)) return name;
    return `${name} ${position}`;
  }
  return name;
}
