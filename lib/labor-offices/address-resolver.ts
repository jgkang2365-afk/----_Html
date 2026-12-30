import { toShortName } from "@/lib/constants/designated-offices";
import { classifyKnownDesignatedOffice } from "@/lib/utils/jurisdiction-matcher";

export type LaborOfficeMatchStatus = "matched" | "unmatched" | "ambiguous";

export interface LaborOfficeMasterRow {
  office_code: string | null;
  current_official_name: string | null;
  current_short_name: string | null;
  jurisdiction_reference: string | null;
  phone?: string | null;
  fax?: string | null;
  is_active?: boolean | null;
}

export interface LaborOfficeAliasRow {
  office_code: string | null;
  business_office_name: string | null;
  document_office_name: string | null;
  mapping_note?: string | null;
  is_active?: boolean | null;
}

export interface LaborOfficeDirectory {
  offices: LaborOfficeMasterRow[];
  aliases: LaborOfficeAliasRow[];
}

export interface LaborOfficeAddressResolution {
  status: LaborOfficeMatchStatus;
  officeCode: string | null;
  currentOfficialName: string | null;
  currentShortName: string | null;
  officeJurisdictionDisplay: string | null;
  officeJurisdictionPersistence: string | null;
  designatedOffice: string | null;
}

export const CURRENT_MASTER_ALIAS_NOTE = "현재 관서 마스터에 직접 연결";
const HISTORICAL_OFFICE_ALIAS_NOTE = "관서 명칭 변경 이력";
// 도로명이나 건물명 중간의 '시' 등을 행정구역 접미사로 해석하지 않는다.
const ADMIN_SUFFIX_PATTERN = /[가-힣0-9]+(?:시|군|구|읍|면|동|리)(?![가-힣])/g;
const DETAIL_SUFFIX_PATTERN = /(?:읍|면|동|리)$/;
const SIGUNGU_SUFFIX_PATTERN = /(?:시|군|구)$/;
const ADMINISTRATIVE_UNIT_SUFFIX_PATTERN = /(?:시|군|구)$/;
const GENERIC_DISTRICTS = new Set(["중구", "서구", "남구", "동구", "북구"]);
const METROPOLITAN_CITIES = new Set(["서울", "부산", "대구", "인천", "광주", "대전", "울산", "세종"]);
const WHOLE_REGION_SCORE = 10;
const SIDO_NAMES = [
  "서울",
  "부산",
  "대구",
  "인천",
  "광주",
  "대전",
  "울산",
  "세종",
  "경기",
  "강원",
  "충북",
  "충남",
  "전북",
  "전남",
  "경북",
  "경남",
  "제주",
] as const;

const SIDO_ALIASES: Array<[RegExp, string]> = [
  [/서울특별시|서울시/g, "서울"],
  [/부산광역시|부산시/g, "부산"],
  [/대구광역시|대구시/g, "대구"],
  [/인천광역시|인천시/g, "인천"],
  // 새 관할표와 종전 광주·전남 주소 양쪽에서 같은 광역권을 인식한다.
  [/전남광주통합특별시/g, "전남 광주"],
  [/광주광역시/g, "광주"],
  [/대전광역시|대전시/g, "대전"],
  [/울산광역시|울산시/g, "울산"],
  [/세종특별자치시|세종시/g, "세종"],
  [/경기도/g, "경기"],
  [/강원특별자치도|강원도/g, "강원"],
  [/충청북도/g, "충북"],
  [/충청남도/g, "충남"],
  [/전북특별자치도|전라북도/g, "전북"],
  [/전라남도/g, "전남"],
  [/경상북도/g, "경북"],
  [/경상남도/g, "경남"],
  [/제주특별자치도|제주도/g, "제주"],
];

const emptyResolution = (
  status: Exclude<LaborOfficeMatchStatus, "matched">
): LaborOfficeAddressResolution => ({
  status,
  officeCode: null,
  currentOfficialName: null,
  currentShortName: null,
  officeJurisdictionDisplay: null,
  officeJurisdictionPersistence: null,
  designatedOffice: null,
});

function normalizeAdministrativeText(value: unknown): string {
  let normalized = String(value ?? "").normalize("NFKC");
  for (const [pattern, replacement] of SIDO_ALIASES) {
    normalized = normalized.replace(pattern, replacement + " ");
  }
  return normalized
    .replace(/[·ㆍ/&]/g, " ")
    .replace(/[()\[\],]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function compact(value: unknown): string {
  return normalizeAdministrativeText(value).replace(/\s+/g, "");
}

function extractSidos(value: unknown): Array<(typeof SIDO_NAMES)[number]> {
  const tokens = new Set(normalizeAdministrativeText(value).split(" ").filter(Boolean));
  return SIDO_NAMES.filter((sido) => tokens.has(sido));
}

function extractAdminTokens(value: unknown): string[] {
  const tokens = normalizeAdministrativeText(value).match(ADMIN_SUFFIX_PATTERN) || [];
  // '대구'처럼 '구'로 끝나는 시도명은 구 단위 일치로 중복 집계하지 않는다.
  return Array.from(new Set(tokens)).filter(
    (token) => !SIDO_NAMES.includes(token as (typeof SIDO_NAMES)[number])
  );
}

function stripAdministrativeUnitSuffix(value: string): string {
  return value.replace(ADMINISTRATIVE_UNIT_SUFFIX_PATTERN, "");
}

/**
 * master 관할 segment의 시·군·구 표기와 접미사가 생략된 행정구역명을
 * 동일한 비교 단위로 만든다. `광주` 같은 시·도명은 축약 시군구로 취급하지
 * 않아 광주광역시와 경기도 광주시가 합쳐지지 않게 한다.
 */
export function normalizeJurisdictionReferenceToken(value: unknown): string | null {
  const normalized = normalizeAdministrativeText(value);
  if (!normalized) return null;

  const sigunguTokens = extractAdminTokens(normalized).filter((token) =>
    SIGUNGU_SUFFIX_PATTERN.test(token)
  );
  if (sigunguTokens.length === 1) {
    return stripAdministrativeUnitSuffix(sigunguTokens[0]);
  }
  if (sigunguTokens.length > 1) return null;

  const bareCandidates = normalized
    .split(" ")
    .map((part) => part.trim())
    .filter(
      (part) =>
        /^[가-힣0-9]{2,}$/.test(part) &&
        !SIDO_NAMES.includes(part as (typeof SIDO_NAMES)[number])
    );
  return bareCandidates.length === 1 ? bareCandidates[0] : null;
}

function stripExclusions(reference: string): string {
  return reference.replace(/\([^)]*제외[^)]*\)/g, " ");
}

// 관할표의 특정 산업단지 이름이 있어야 단지 예외를 적용한다.
function containsArea(addressCompact: string, area: string): boolean {
  const name = compact(area);
  const index = addressCompact.indexOf(name);
  if (index < 0) return false;
  return !name.endsWith("산업단지") ||
    !/^(?:외|밖|제외|아님|아닌)/.test(addressCompact.slice(index + name.length));
}

function exclusionMatches(addressCompact: string, reference: string): boolean {
  const exclusions = Array.from(reference.matchAll(/\(([^)]*제외[^)]*)\)/g));

  return exclusions.some((match) => {
    const requiredParts = normalizeAdministrativeText(match[1])
      .split(" ")
      .map((part) => part.trim())
      .filter(
        (part) =>
          part.length >= 2 &&
          !["제외", "내", "단", "단,"].includes(part)
      );
    return requiredParts.length > 0 && requiredParts.every((part) => containsArea(addressCompact, part));
  });
}

function addressParts(address: string) {
  const addressTokens = new Set(extractAdminTokens(address));
  const addressSigunguTokens = [...addressTokens].filter(token => SIGUNGU_SUFFIX_PATTERN.test(token));
  return {
    addressTokens, addressSigunguTokens,
    addressSidos: extractSidos(address),
    addressCompact: compact(address),
    abbreviatedArea: addressSigunguTokens.length ? null : normalizeJurisdictionReferenceToken(address),
  };
}

function scoreOfficeForAddress(parts: ReturnType<typeof addressParts>, office: LaborOfficeMasterRow): number | null {
  const { addressTokens, addressSigunguTokens, addressSidos, addressCompact, abbreviatedArea } = parts;
  const reference = String(office.jurisdiction_reference ?? "").trim();
  if (!reference || exclusionMatches(addressCompact, reference)) return null;
  const positiveReference = stripExclusions(reference);
  const referenceSidos = extractSidos(positiveReference);

  if (
    addressSidos.length > 0 &&
    referenceSidos.length > 0 &&
    !addressSidos.some((sido) => referenceSidos.includes(sido))
  ) {
    return null;
  }

  const segments = positiveReference
    .replace(/[()]/g, ",")
    .split(",")
    .map((segment) => segment.trim())
    .filter(Boolean);
  let bestScore = 0;
  let segmentSidos = referenceSidos.length === 1 ? referenceSidos : [];

  for (const segment of segments) {
    // '대구 중구, 동구, ... 경북 경산시'에서 동구는 앞서 명시한 대구에만 속한다.
    if (referenceSidos.length > 1) {
      const explicitSidos = extractSidos(segment);
      if (explicitSidos.length) segmentSidos = explicitSidos;
    }
    if (addressSidos.length && segmentSidos.length &&
        !addressSidos.some((sido) => segmentSidos.includes(sido))) continue;
    const segmentTokens = extractAdminTokens(segment);
    const explicitSigunguMatches = segmentTokens.filter(
      (token) => SIGUNGU_SUFFIX_PATTERN.test(token) && addressTokens.has(token)
    );
    const normalizedReferenceToken = normalizeJurisdictionReferenceToken(segment);
    const abbreviatedSigunguMatches =
      explicitSigunguMatches.length === 0 &&
      segmentTokens.every((token) => !SIGUNGU_SUFFIX_PATTERN.test(token)) &&
      normalizedReferenceToken
        ? addressSigunguTokens.filter(
            (token) => stripAdministrativeUnitSuffix(token) === normalizedReferenceToken
          )
        : [];
    // '아산', '충남 아산'도 같은 관할표의 '아산시'와 비교한다.
    const sigunguMatches = abbreviatedArea && normalizedReferenceToken === abbreviatedArea
      ? [abbreviatedArea]
      : [...explicitSigunguMatches, ...abbreviatedSigunguMatches];
    if (sigunguMatches.length === 0) continue;

    const segmentDetails = segmentTokens.filter(
      (token) =>
        DETAIL_SUFFIX_PATTERN.test(token) &&
        !(
          abbreviatedSigunguMatches.length > 0 &&
          normalizedReferenceToken === token
        )
    );
    if (segmentDetails.length) {
      const lastDetail = segmentDetails[segmentDetails.length - 1];
      const normalized = normalizeAdministrativeText(segment);
      const qualifier = normalized.slice(normalized.lastIndexOf(lastDetail) + lastDetail.length).trim();
      if (qualifier && !containsArea(addressCompact, qualifier)) continue;
      // '칠곡군 구미국가산업단지'처럼 읍·리가 생략된 경우에도 명시된 단지명을 사용한다.
      // 다른 읍·면·리가 명시되면 그 주소에 단지 예외를 적용하지 않는다.
      if (qualifier.endsWith("산업단지")) {
        const conflictingArea = [...addressTokens].some(token =>
          /[읍면리]$/.test(token) && !segmentDetails.includes(token)
        );
        if (conflictingArea) continue;
      } else if (!segmentDetails.every(detail => addressTokens.has(detail))) continue;
    }

    const genericOnly = sigunguMatches.every((token) => GENERIC_DISTRICTS.has(token));
    // 동구·서구 등은 주소와 관할표의 시도가 일치해야 근거로 사용할 수 있다.
    if (genericOnly && !addressSidos.some((sido) => segmentSidos.includes(sido))) continue;

    const score =
      100 +
      Math.max(...sigunguMatches.map((token) => token.length)) * 10 +
      segmentDetails.length * 100;
    bestScore = Math.max(bestScore, score);
  }

  if (bestScore > 0) return bestScore;

  // '대전광역시'는 시 전체 관할이지만 '충청남도 금산군'은 충남 전체 관할이 아니다.
  const standaloneReferenceSidos = segments
    .map((segment) => normalizeAdministrativeText(segment))
    .filter((segment): segment is (typeof SIDO_NAMES)[number] =>
      SIDO_NAMES.includes(segment as (typeof SIDO_NAMES)[number])
    );
  if (addressSidos.some((sido) => standaloneReferenceSidos.includes(sido))) {
    return WHOLE_REGION_SCORE;
  }

  return null;
}

function getLaborOfficeFamilyKey(office: LaborOfficeMasterRow): string | null {
  const officialName = String(office.current_official_name ?? "").trim();
  return officialName.match(/^(.+?지방고용노동청)/)?.[1] || null;
}

function getFamilySidoContexts(
  offices: LaborOfficeMasterRow[]
): Map<string, Set<(typeof SIDO_NAMES)[number]>> {
  const contexts = new Map<string, Set<(typeof SIDO_NAMES)[number]>>();
  for (const office of offices) {
    const familyKey = getLaborOfficeFamilyKey(office);
    if (!familyKey) continue;
    const sidos = extractSidos(office.jurisdiction_reference);
    if (sidos.length === 0) continue;
    const context = contexts.get(familyKey) || new Set<(typeof SIDO_NAMES)[number]>();
    sidos.forEach((sido) => context.add(sido));
    contexts.set(familyKey, context);
  }
  return contexts;
}

function selectPersistenceAlias(
  office: LaborOfficeMasterRow,
  aliases: LaborOfficeAliasRow[]
): string | null {
  const officeCode = String(office.office_code ?? "").trim();
  const candidates = aliases.filter(
    (alias) => String(alias.office_code ?? "").trim() === officeCode && alias.mapping_note !== HISTORICAL_OFFICE_ALIAS_NOTE
  );
  if (candidates.length === 0) return null;

  const directCandidates = candidates.filter(
    (alias) => String(alias.mapping_note ?? "").trim() === CURRENT_MASTER_ALIAS_NOTE
  );
  if (directCandidates.length === 1) {
    return String(directCandidates[0].business_office_name ?? "").trim() || null;
  }

  const currentOfficialName = String(office.current_official_name ?? "").trim();
  const currentNameCandidates = candidates.filter(
    (alias) => String(alias.business_office_name ?? "").trim() === currentOfficialName
  );
  if (currentNameCandidates.length === 1) return currentOfficialName;

  if (candidates.length === 1) {
    return String(candidates[0].business_office_name ?? "").trim() || null;
  }

  return null;
}

/**
 * labor_offices.current_short_name 전용 표시 규칙이다. 이미 `OO지청` 형태인
 * master 약칭은 지역 접두사를 보존하고, 지방고용노동청 본청명만 기존 약칭
 * 변환을 사용한다.
 */
export function toLaborOfficeDisplayName(currentShortName: unknown): string {
  const normalized = String(currentShortName ?? "").replace(/\s+/g, "").trim();
  if (!normalized) return "";
  if (normalized.endsWith("지청") && !normalized.includes("지방고용노동청")) {
    return normalized.slice(0, -2);
  }
  return toShortName(normalized);
}

function buildMatchedResolution(
  office: LaborOfficeMasterRow,
  aliases: LaborOfficeAliasRow[]
): LaborOfficeAddressResolution {
  const officeCode = String(office.office_code ?? "").trim();
  const currentOfficialName = String(office.current_official_name ?? "").trim();
  const currentShortName = String(office.current_short_name ?? "").trim();
  const officeJurisdictionDisplay = toLaborOfficeDisplayName(currentShortName);
  const officeJurisdictionPersistence = selectPersistenceAlias(office, aliases);

  if (!officeCode || !officeJurisdictionDisplay || !officeJurisdictionPersistence) {
    return {
      ...emptyResolution("ambiguous"),
      officeCode: officeCode || null,
      currentOfficialName: currentOfficialName || null,
      currentShortName: currentShortName || null,
      officeJurisdictionDisplay: officeJurisdictionDisplay || null,
    };
  }

  return {
    status: "matched",
    officeCode,
    currentOfficialName: currentOfficialName || null,
    currentShortName: currentShortName || null,
    officeJurisdictionDisplay,
    officeJurisdictionPersistence,
    designatedOffice: classifyKnownDesignatedOffice(officeJurisdictionDisplay),
  };
}

export function resolveLaborOfficeAddressFromDirectory(
  address: string | null | undefined,
  directory: LaborOfficeDirectory
): LaborOfficeAddressResolution {
  const normalizedAddress = normalizeAdministrativeText(address)
    .replace(/^(서울|부산|대구|인천|광주|대전|울산)([가-힣]+구)(?=\s|$)/, "$1 $2")
    .replace(/^경기 광주(?=\s|$)/, "경기 광주시")
    .replace(/^(경북 )?칠곡 (?=석적읍|구미국가)/, "$1칠곡군 ");
  if (!normalizedAddress) return emptyResolution("unmatched");

  const parts = addressParts(normalizedAddress);
  const { addressSidos, addressSigunguTokens } = parts;
  if (addressSidos.length > 1 && !normalizedAddress.startsWith("전남 광주")) {
    return emptyResolution("ambiguous");
  }
  const firstArea = addressSigunguTokens[0];
  if (addressSidos.length === 1 && METROPOLITAN_CITIES.has(addressSidos[0]) && firstArea?.endsWith("시")) {
    return emptyResolution("unmatched");
  }
  const scored = directory.offices
    .filter(office => office.is_active !== false)
    .map((office) => ({ office, score: scoreOfficeForAddress(parts, office) }))
    .filter((candidate): candidate is { office: LaborOfficeMasterRow; score: number } =>
      candidate.score !== null
    );
  if (scored.length === 0) {
    const needsRegion = GENERIC_DISTRICTS.has(normalizedAddress) ||
      normalizedAddress.split(" ").every(part => addressSidos.some(sido => sido === part));
    return emptyResolution(needsRegion ? "ambiguous" : "unmatched");
  }

  const highestScore = Math.max(...scored.map((candidate) => candidate.score));
  // 시 전체 관할을 적용할 때도 다른 지역에 명시된 고유 구 이름과의 충돌은 거른다.
  if (highestScore === WHOLE_REGION_SCORE && firstArea?.endsWith("구") && !GENERIC_DISTRICTS.has(firstArea) &&
      directory.offices.some(office => office.is_active !== false &&
        extractAdminTokens(office.jurisdiction_reference).includes(firstArea))) {
    return emptyResolution("unmatched");
  }
  const bestCandidates = scored.filter((candidate) => candidate.score === highestScore);
  if (bestCandidates.length !== 1) {
    const familyContexts = getFamilySidoContexts(directory.offices);
    const candidatesWithContexts = bestCandidates.map((candidate) => {
      const familyKey = getLaborOfficeFamilyKey(candidate.office);
      return {
        ...candidate,
        context: familyKey ? familyContexts.get(familyKey) : undefined,
      };
    });
    // 같은 시군명이 여러 관서에 있을 때 모든 후보가 master 내부의 명시적
    // 광역권 context를 가진 경우에만 시·도로 동률을 해소한다. context가
    // 하나라도 없으면 추측하지 않고 ambiguous를 유지한다.
    if (
      addressSidos.length > 0 &&
      candidatesWithContexts.every((candidate) => candidate.context?.size)
    ) {
      const contextualMatches = candidatesWithContexts.filter((candidate) =>
        addressSidos.some((sido) => candidate.context?.has(sido))
      );
      if (contextualMatches.length === 1) {
        return buildMatchedResolution(contextualMatches[0].office, directory.aliases);
      }
    }
    return emptyResolution("ambiguous");
  }

  return buildMatchedResolution(bestCandidates[0].office, directory.aliases);
}

export function resolveLaborOfficeByStoredJurisdiction(
  officeJurisdiction: string | null | undefined,
  directory: LaborOfficeDirectory
): LaborOfficeAddressResolution {
  const stored = String(officeJurisdiction ?? "").trim();
  if (!stored) return emptyResolution("unmatched");

  const aliasOfficeCodes = Array.from(
    new Set(
      directory.aliases
        .filter(
          (alias) =>
            String(alias.business_office_name ?? "").trim() === stored ||
            String(alias.document_office_name ?? "").trim() === stored
        )
        .map((alias) => String(alias.office_code ?? "").trim())
        .filter(Boolean)
    )
  );
  const directOfficeCodes = directory.offices
    .filter(
      (office) =>
        String(office.current_official_name ?? "").trim() === stored ||
        String(office.current_short_name ?? "").trim() === stored
    )
    .map((office) => String(office.office_code ?? "").trim())
    .filter(Boolean);
  const displayOfficeCodes = directory.offices
    .filter((office) => toLaborOfficeDisplayName(office.current_short_name) === stored)
    .map((office) => String(office.office_code ?? "").trim())
    .filter(Boolean);
  const candidateCodes =
    aliasOfficeCodes.length > 0
      ? aliasOfficeCodes
      : directOfficeCodes.length > 0
        ? directOfficeCodes
        : displayOfficeCodes;
  const uniqueCodes = Array.from(new Set(candidateCodes));
  if (uniqueCodes.length !== 1) {
    return emptyResolution(uniqueCodes.length === 0 ? "unmatched" : "ambiguous");
  }

  const candidates = directory.offices.filter(
    (office) => String(office.office_code ?? "").trim() === uniqueCodes[0]
  );
  if (candidates.length !== 1) return emptyResolution("ambiguous");
  return buildMatchedResolution(candidates[0], directory.aliases);
}

export async function loadLaborOfficeDirectory(supabase: any): Promise<LaborOfficeDirectory> {
  const { data, error } = await supabase.rpc("labor_office_excel_state");
  if (error) throw error;
  const directory = data as LaborOfficeDirectory;
  return {
    offices: directory.offices.filter((office) => office.is_active !== false),
    aliases: directory.aliases,
  };
}

export async function resolveLaborOfficeByAddress(
  supabase: any,
  address: string | null | undefined
): Promise<LaborOfficeAddressResolution> {
  const directory = await loadLaborOfficeDirectory(supabase);
  return resolveLaborOfficeAddressFromDirectory(address, directory);
}
