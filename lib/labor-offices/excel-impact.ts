import type { createClient } from "@/lib/supabase/server";
import { CURRENT_MASTER_ALIAS_NOTE, resolveLaborOfficeAddressFromDirectory, type LaborOfficeAddressResolution } from "./address-resolver";
import type { AddressImpact, AddressImpactExample, ExcelDirectory, OfficeChange } from "./excel";

const PAGE_SIZE = 500;
const EXAMPLE_LIMIT = 50;

function resolutionLabel(resolution: LaborOfficeAddressResolution) {
  if (resolution.status === "ambiguous") return "복수 후보 또는 관서 정보 미완료";
  if (resolution.status === "unmatched") return "일치하는 관서 없음";
  return resolution.currentOfficialName || resolution.officeJurisdictionDisplay || "담당 관서";
}

export async function previewLaborOfficeImpact(
  supabase: Awaited<ReturnType<typeof createClient>>,
  state: ExcelDirectory,
  changes: OfficeChange[],
): Promise<AddressImpact | null> {
  if (!changes.some(({ before, after }) => !before || before.is_active !== after.is_active ||
    before.jurisdiction_reference !== after.jurisdiction_reference || before.current_short_name !== after.current_short_name ||
    before.current_official_name !== after.current_official_name)) return null;

  const replacing = new Set(changes.map(({ officeCode }) => officeCode));
  const before = { offices: state.offices.filter((office) => office.is_active), aliases: state.aliases };
  const after = {
    offices: [
      ...before.offices.filter((office) => !replacing.has(office.office_code)),
      ...changes.filter(({ after }) => after.is_active).map(({ officeCode, row, after }) => ({
        ...after, office_code: officeCode ?? `preview-row-${row}`,
      })),
    ],
    aliases: [
      ...state.aliases,
      ...changes.filter(({ officeCode, after }) => !officeCode && after.is_active).map(({ row, after }) => ({
        office_code: `preview-row-${row}`, business_office_name: after.current_official_name,
        document_office_name: null, mapping_note: CURRENT_MASTER_ALIAS_NOTE, is_active: true,
      })),
    ],
  };

  const counts = { checked: 0, changed: 0, ambiguous: 0, unmatched: 0 };
  const flagged: AddressImpactExample[] = [];
  const moved: AddressImpactExample[] = [];
  const resolved = new Map<string, { previous: LaborOfficeAddressResolution; next: LaborOfficeAddressResolution }>();

  for (let start = 0; ; start += PAGE_SIZE) {
    const { data: businesses, error } = await supabase.from("measurement_target_business")
      .select("id,business_name,address").not("address", "is", null).neq("address", "")
      .order("id").range(start, start + PAGE_SIZE - 1);
    if (error) throw error;

    for (const business of businesses ?? []) {
      const address = business.address.trim();
      if (!address) continue;
      counts.checked++;
      let pair = resolved.get(address);
      if (!pair) {
        pair = {
          previous: resolveLaborOfficeAddressFromDirectory(address, before),
          next: resolveLaborOfficeAddressFromDirectory(address, after),
        };
        resolved.set(address, pair);
      }

      const { previous, next } = pair;
      if (previous.status === next.status && previous.officeCode === next.officeCode &&
        previous.currentOfficialName === next.currentOfficialName &&
        previous.officeJurisdictionDisplay === next.officeJurisdictionDisplay) continue;

      if (next.status === "matched") counts.changed++;
      else counts[next.status]++;
      const examples = next.status === "matched" ? moved : flagged;
      if (examples.length < EXAMPLE_LIMIT) {
        examples.push({ businessName: business.business_name ?? "", address, before: resolutionLabel(previous), after: resolutionLabel(next) });
      }
    }
    if ((businesses?.length ?? 0) < PAGE_SIZE) break;
  }

  return { ...counts, examples: [...flagged, ...moved].slice(0, EXAMPLE_LIMIT) };
}
