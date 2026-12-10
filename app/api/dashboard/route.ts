import { NextResponse, NextRequest } from "next/server";
export const dynamic = 'force-dynamic';
import { createClient } from "@/lib/supabase/server";
import { checkPermission } from "@/lib/auth/check-permission";
import { getKSTDateString, getKSTYear, getKSTMonth } from "@/lib/utils/date-utils";
import { addMonthlyRevenueEntries } from "@/lib/dashboard/monthly-revenue";

export async function GET(request: NextRequest) {
  try {
    // 환경 변수 확인 및 권한 확인은 기존과 동일
    if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
      return NextResponse.json({ error: "서버 설정 오류" }, { status: 500 });
    }

    try {
      await checkPermission("dashboard:read");
    } catch (permissionError: any) {
      if (permissionError?.message === "Unauthorized") return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
      if (permissionError?.message === "Forbidden") return NextResponse.json({ error: "권한이 없습니다." }, { status: 403 });
      return NextResponse.json({ error: "권한 확인 오류" }, { status: 500 });
    }

    const { searchParams } = new URL(request.url);
    const startYearParam = searchParams.get("startYear");
    const endYearParam = searchParams.get("endYear");
    const yearParam = searchParams.get("year");
    const periodParam = searchParams.get("period");

    const startYear = startYearParam && startYearParam !== "전체" && startYearParam !== ""
      ? parseInt(startYearParam)
      : (yearParam && yearParam !== "전체" && yearParam !== "" ? parseInt(yearParam) : null);

    const endYear = endYearParam && endYearParam !== "전체" && endYearParam !== ""
      ? parseInt(endYearParam)
      : (yearParam && yearParam !== "전체" && yearParam !== "" ? parseInt(yearParam) : null);

    const targetPeriod = periodParam && periodParam !== "전체" && periodParam !== "" ? periodParam.trim() : null;

    const supabase = await createClient();

    const applyFilters = (query: any, type: 'measurement' | 'other' = 'measurement') => {
      const yearCol = type === 'other' ? "revenue_year" : "measurement_year";
      if (startYear) {
        query = query.gte(yearCol, startYear);
      }
      if (endYear) {
        query = query.lte(yearCol, endYear);
      }
      if (targetPeriod) {
        query = query.ilike(type === 'other' ? "revenue_period" : "measurement_period", `%${targetPeriod}%`);
      }
      return query;
    };

    // 1~8, 10, 12, 13번 데이터 조회 (기존 로직 유지)
    // -------------------------------------------------------------------------------- //
    // 1. 측정건수
    let q1 = supabase.from("measurement_journal").select("id, completion_status, k2b_send_date, measurement_period, code, business_name, note, business_category, designated_office, manager_name, manager_mobile");
    q1 = applyFilters(q1, 'measurement');
    const { data: allJournals } = await q1;
    // 수시 주기 원천 배제
    const journalsFiltered = allJournals?.filter((j) => !j.measurement_period?.includes("(수시)")) || [];
    const totalCount = journalsFiltered.length;
    const k2bSentCount = journalsFiltered.filter((j) => j.k2b_send_date !== null && j.k2b_send_date !== "").length || 0;
    const completeCount = k2bSentCount;
    const incompleteCount = totalCount - completeCount;
    const completionRate = totalCount > 0 ? (completeCount / totalCount) * 100 : 0;

    // 신규사업장 발굴률 계산 (건설업 제외, 비고에 '최초실시'가 포함된 건)
    const isConstruction = (category: string | null) => {
      if (!category) return false;
      const cleanCat = category.trim();
      return cleanCat.includes("건설") || cleanCat.includes("건설업");
    };
    const nonConstructionJournals = journalsFiltered.filter((j) => !isConstruction(j.business_category));
    const totalNonConstruction = nonConstructionJournals.length;
    const newBusinessCount = nonConstructionJournals.filter((j) => j.note?.includes("최초실시")).length;
    const newBusinessRate = totalNonConstruction > 0 ? (newBusinessCount / totalNonConstruction) * 100 : 0;

    const newBusinessList = nonConstructionJournals
      .filter((j) => j.note?.includes("최초실시"))
      .map((j) => ({
        code: j.code,
        business_name: j.business_name,
        period: j.measurement_period,
        designated_office: j.designated_office || "미지정",
        manager_name: j.manager_name || "-",
        manager_mobile: j.manager_mobile || "-"
      }));

    // 1-2. 실시율 = 측정일지 등록 건수 / 거래종료 제외 측정대상사업장 건수
    let qExecution = supabase.from("measurement_target_business").select("id, is_registered, period");
    if (startYear) qExecution = qExecution.gte("year", startYear);
    if (endYear) qExecution = qExecution.lte("year", endYear);
    if (targetPeriod) qExecution = qExecution.ilike("period", `%${targetPeriod}%`);
    const { data: targetBusinesses } = await qExecution;

    const activeTargets = (targetBusinesses || []).filter((target) =>
      target.is_registered !== "거래종료" &&
      target.is_registered !== "종료" &&
      target.is_registered !== "거래 종료" &&
      target.is_registered !== "이월"
    ).length;
    const executedTargets = allJournals?.length || 0;
    const executionRate = activeTargets > 0 ? (executedTargets / activeTargets) * 100 : 0;

    // 2. 매출현황
    let q2 = supabase.from("measurement_journal").select("measurement_fee_total, measurement_fee_business, measurement_fee_national, deposit_total");
    q2 = applyFilters(q2, 'measurement');
    const { data: revenueData } = await q2;
    let totalMeasurementFee = 0;
    let totalDeposit = 0;
    revenueData?.forEach((item) => {
      totalMeasurementFee += parseFloat(item.measurement_fee_total?.toString() || "0") || 0;
      totalDeposit += parseFloat(item.deposit_total?.toString() || "0") || 0;
    });

    let totalOtherRevenue = 0;
    try {
      let qOther = supabase.from("other_revenue").select("total_amount");
      qOther = applyFilters(qOther, 'other');
      const { data: otherRevenueData } = await qOther;
      otherRevenueData?.forEach((item) => {
        totalOtherRevenue += parseFloat(item.total_amount?.toString() || "0") || 0;
      });
    } catch { }
    const depositRate = totalMeasurementFee > 0 ? (totalDeposit / totalMeasurementFee) * 100 : 0;

    // 5. 측정주기별 통계
    let q5 = supabase.from("measurement_journal").select("measurement_period, completion_status");
    q5 = applyFilters(q5, 'measurement');
    const { data: periodData } = await q5;
    const periodStats: Record<string, { total: number; complete: number; incomplete: number }> = {
      상반기: { total: 0, complete: 0, incomplete: 0 },
      하반기: { total: 0, complete: 0, incomplete: 0 },
    };
    periodData?.forEach((item) => {
      const period = item.measurement_period || "";
      const key = period.includes("상반기") ? "상반기" : (period.includes("하반기") ? "하반기" : null);
      if (key) {
        periodStats[key].total += 1;
        if (item.completion_status === "완료") periodStats[key].complete += 1;
        else periodStats[key].incomplete += 1;
      }
    });

    // 6. 국고지원 현황
    let q6 = supabase.from("measurement_journal").select("national_support_status").not("national_support_status", "is", null);
    q6 = applyFilters(q6, 'measurement');
    const { data: nationalSupportData } = await q6;
    const nationalSupportStats = {
      지원: nationalSupportData?.filter((item) => item.national_support_status === "대상" || item.national_support_status === "지원").length || 0,
      비대상: nationalSupportData?.filter((item) => item.national_support_status === "비대상" || item.national_support_status === "미지원").length || 0,
      전체: nationalSupportData?.length || 0,
    };

    // 7. 측정 경과 일수 현황 (K2B 미전송 건 전체)
    // 조건: k2b_send_date IS NULL
    // 필터: measurement_end_date >= '2025-12-25' AND 경과일수 >= 20 (즉, end_date <= today - 20)
    const todayStr = getKSTDateString();
    const todayK2b = new Date(todayStr + 'T00:00:00');
    const twentyDaysAgo = new Date(todayK2b);
    twentyDaysAgo.setDate(todayK2b.getDate() - 20);
    const twentyDaysAgoStr = twentyDaysAgo.toISOString().split('T')[0];

    let q7 = supabase.from("measurement_journal")
      .select("id, code, measurement_year, measurement_period, business_name, measurement_end_date, measurer")
      .is("k2b_send_date", null)
      .not("measurement_end_date", "is", null)
      .gte("measurement_end_date", "2025-12-25")
      .lte("measurement_end_date", twentyDaysAgoStr)
      .order("measurement_end_date", { ascending: true })
      .limit(1000);

    q7 = applyFilters(q7, 'measurement');
    const { data: overdueItems } = await q7;

    // 예비조사 데이터 조회 (보고서 담당자 매칭용)
    const codes = overdueItems?.map(item => item.code).filter(Boolean) || [];
    const years = overdueItems?.map(item => item.measurement_year).filter(Boolean) || [];
    const periods = overdueItems?.map(item => item.measurement_period).filter(Boolean) || [];

    let surveyMap: Record<string, string> = {};
    if (codes.length > 0) {
      // 디버깅: 키 확인
      console.log('[Dashboard] Overdue Items Sample Keys:', {
        code: codes[0],
        year: years[0],
        period: periods[0]
      });

      const { data: surveyData, error: surveyError } = await supabase
        .from("preliminary_survey")
        .select("code, year, period, report_writer")
        .in("code", codes)
        .in("year", years) // 최적화: 관련된 연도만 조회
        .limit(2000); // 충분한 limit 설정

      if (surveyError) {
        console.error('[Dashboard] Survey Fetch Error:', surveyError);
      }

      surveyData?.forEach(item => {
        // 키 생성: code-year-period (문자열 변환 및 공백 제거)
        const key = `${String(item.code || '').trim()}-${String(item.year || '').trim()}-${String(item.period || '').trim()}`;
        if (item.report_writer) {
          surveyMap[key] = item.report_writer;
        }
      });

      console.log('[Dashboard] Survey Map Size:', Object.keys(surveyMap).length, 'Sample:', Object.keys(surveyMap)[0]);
    }

    const processedOverdueItems = overdueItems?.map(item => {
      const endDate = new Date(item.measurement_end_date);
      const today = new Date(getKSTDateString() + 'T00:00:00');
      const elapsed = Math.floor((today.getTime() - endDate.getTime()) / (1000 * 60 * 60 * 24));
      const remaining = 30 - elapsed;

      // 보고서 담당자 매칭 (예비조사 우선 -> 없으면 existing measurer)
      // 정확한 매칭을 위해 code, year, period 사용 (문자열 변환 및 공백 제거)
      const key = `${String(item.code || '').trim()}-${String(item.measurement_year || '').trim()}-${String(item.measurement_period || '').trim()}`;
      const reportWriter = surveyMap[key];

      // report_writer가 콤마로 구분된 경우 첫 번째 사람만 표시 (선택사항)
      // const displayWriter = reportWriter ? reportWriter.split(',')[0].trim() : (item.measurer || "-");
      const displayWriter = reportWriter || item.measurer || "-";

      return {
        id: item.id,
        business_name: item.business_name,
        measurement_end_date: item.measurement_end_date,
        measurer: displayWriter,
        elapsed_days: elapsed,
        remaining_days: remaining,
        status_prediction: elapsed <= 30 ? "적합" : "부적합"
      };
    }) || [];

    // 8. K2B 전송 현황
    let q8 = supabase.from("measurement_journal").select("id, k2b_send_date").not("k2b_send_date", "is", null);
    q8 = applyFilters(q8, 'measurement');
    const { data: k2bData } = await q8;
    const k2bStats = { 전송완료: k2bData?.length || 0, 미전송: totalCount - (k2bData?.length || 0) };

    // 9. 연도/주기별 측정건수 추이 (필터 미적용)
    const { data: countTrendData } = await supabase.from("measurement_journal").select("measurement_year, measurement_period");
    const countTrendMap: Record<string, number> = {};
    countTrendData?.forEach((item) => {
      if (item.measurement_year && item.measurement_period) {
        const key = `${item.measurement_year}-${item.measurement_period}`;
        countTrendMap[key] = (countTrendMap[key] || 0) + 1;
      }
    });
    const countTrendList = Object.entries(countTrendMap)
      .map(([key, count]) => ({ year: parseInt(key.split("-")[0]), period: key.split("-")[1], count }))
      .sort((a, b) => b.year - a.year || (a.period === "상반기" ? -1 : 1));

    // 10. 평균 측정 기간
    let q10 = supabase.from("measurement_journal").select("measurement_start_date, measurement_end_date").not("measurement_start_date", "is", null).not("measurement_end_date", "is", null);
    q10 = applyFilters(q10, 'measurement');
    const { data: measurementPeriodData } = await q10;
    let totalDays = 0; let validPeriodCount = 0;
    measurementPeriodData?.forEach((item) => {
      const startDate = new Date(item.measurement_start_date);
      const endDate = new Date(item.measurement_end_date);
      const days = Math.floor((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
      if (days >= 0) { totalDays += days; validPeriodCount += 1; }
    });
    const averageMeasurementDays = validPeriodCount > 0 ? Math.round(totalDays / validPeriodCount) : 0;

    // 12. 지정지청별 매출
    let q12 = supabase.from("measurement_journal").select("designated_office, measurement_fee_total");
    q12 = applyFilters(q12, 'measurement');
    const { data: officeRevenueData } = await q12;
    const officeRevenueMap: Record<string, number> = {};
    officeRevenueData?.forEach((item) => {
      const office = item.designated_office || "미지정";
      const fee = parseFloat(item.measurement_fee_total?.toString() || "0") || 0;
      officeRevenueMap[office] = (officeRevenueMap[office] || 0) + fee;
    });
    const officeRevenueList = Object.entries(officeRevenueMap).map(([office, amount]) => ({ office, amount })).sort((a, b) => b.amount - a.amount);

    // 13. 측정주기별 매출
    let q13 = supabase.from("measurement_journal").select("measurement_period, measurement_fee_total");
    q13 = applyFilters(q13, 'measurement');
    const { data: periodRevenueData } = await q13;
    const periodRevenueMap: Record<string, number> = { 상반기: 0, 하반기: 0 };
    periodRevenueData?.forEach((item) => {
      const period = item.measurement_period || "";
      if (period.includes("상반기")) periodRevenueMap["상반기"] += parseFloat(item.measurement_fee_total?.toString() || "0") || 0;
      else if (period.includes("하반기")) periodRevenueMap["하반기"] += parseFloat(item.measurement_fee_total?.toString() || "0") || 0;
    });
    const periodRevenueList = Object.entries(periodRevenueMap).map(([period, amount]) => ({ period, amount })).sort((a, b) => a.period === "상반기" ? -1 : 1);

    // 11. 년도별/월별 매출 추이 비교 (수정됨)
    // targetYear 기준 비교: targetYear vs targetYear-1
    // targetYear 없으면: currentYear vs currentYear-1
    const comparisonYear = endYear || getKSTYear();
    const prevYear = comparisonYear - 1;

    // 두 연도를 한 번에 조회하면 Supabase의 행 제한이 양쪽 연도 합계에 적용되므로 연도별로 분리한다.
    const [currentTrendResult, prevTrendResult] = await Promise.all([
      supabase.from("measurement_journal")
        .select("measurement_year, measurement_period, measurement_fee_total, created_at, measurement_start_date")
        .eq("measurement_year", comparisonYear),
      supabase.from("measurement_journal")
        .select("measurement_year, measurement_period, measurement_fee_total, created_at, measurement_start_date")
        .eq("measurement_year", prevYear),
    ]);
    const trendData = [...(currentTrendResult.data ?? []), ...(prevTrendResult.data ?? [])];

    if (currentTrendResult.error) console.error("Current Trend Error:", currentTrendResult.error);
    if (prevTrendResult.error) console.error("Previous Trend Error:", prevTrendResult.error);

    const [currentOtherTrendResult, prevOtherTrendResult] = await Promise.all([
      supabase.from("other_revenue")
        .select("revenue_year, revenue_period, total_amount, invoice_date, created_at")
        .eq("revenue_year", comparisonYear),
      supabase.from("other_revenue")
        .select("revenue_year, revenue_period, total_amount, invoice_date, created_at")
        .eq("revenue_year", prevYear),
    ]);
    const otherTrendData = [...(currentOtherTrendResult.data ?? []), ...(prevOtherTrendResult.data ?? [])];

    if (currentOtherTrendResult.error) console.error("Current Other Revenue Trend Error:", currentOtherTrendResult.error);
    if (prevOtherTrendResult.error) console.error("Previous Other Revenue Trend Error:", prevOtherTrendResult.error);

    // 11-1. 년도별 추이 (전체)
    const { data: yearlyData } = await supabase.from("measurement_journal").select("measurement_year, measurement_fee_total");
    const yearlyRevenueMap: Record<number, number> = {};
    yearlyData?.forEach(item => {
      if (!item.measurement_year) return;
      yearlyRevenueMap[item.measurement_year] = (yearlyRevenueMap[item.measurement_year] || 0) + (parseFloat(item.measurement_fee_total?.toString() || "0") || 0);
    });
    const yearlyRevenueList = Object.entries(yearlyRevenueMap)
      .map(([year, amount]) => ({ year: parseInt(year), amount }))
      .sort((a, b) => a.year - b.year);

    // 11-2. 월별 비교
    const monthlyStats: Record<string, { current: number | null, previous: number }> = {};
    const currentYear = getKSTYear();
    const currentMonth = getKSTMonth();

    for (let i = 1; i <= 12; i++) {
      // 비교 연도가 현재 연도이고, i월이 현재 월보다 미래인 경우 null (데이터 없음) 처리
      // 비교 연도가 과거 연도라면 12월까지 0으로 채움
      let initCurrent: number | null = 0;
      if (comparisonYear === currentYear && i > currentMonth) {
        initCurrent = null;
      }
      monthlyStats[`${i}월`] = { current: initCurrent, previous: 0 };
    }

    addMonthlyRevenueEntries(monthlyStats, (trendData ?? []).map((item) => ({
      year: item.measurement_year,
      period: item.measurement_period,
      amount: item.measurement_fee_total,
      primaryDate: item.measurement_start_date,
      fallbackDate: item.created_at,
    })), comparisonYear, prevYear, targetPeriod);

    // 기타매출은 계산서 발행일 기준으로 합산하고, 발행일이 없으면 등록일을 사용한다.
    addMonthlyRevenueEntries(monthlyStats, (otherTrendData ?? []).map((item) => ({
      year: item.revenue_year,
      period: item.revenue_period,
      amount: item.total_amount,
      primaryDate: item.invoice_date,
      fallbackDate: item.created_at,
    })), comparisonYear, prevYear, targetPeriod);

    const monthlyComparisonList = Object.entries(monthlyStats).map(([month, val]) => ({
      month,
      current: val.current,
      previous: val.previous
    })).sort((a, b) => parseInt(a.month) - parseInt(b.month));

    return NextResponse.json({
      totalCount, incompleteCount, completeCount, completionRate: Math.round(completionRate * 10) / 10,
      executionStats: {
        total: activeTargets,
        executed: executedTargets,
        rate: Math.round(executionRate * 10) / 10
      },
      newBusinessStats: {
        total: totalNonConstruction,
        newCount: newBusinessCount,
        rate: Math.round(newBusinessRate * 10) / 10,
        list: newBusinessList
      },
      revenue: { measurementFee: totalMeasurementFee, otherRevenue: totalOtherRevenue, total: totalMeasurementFee + totalOtherRevenue, deposit: totalDeposit, depositRate: Math.round(depositRate * 10) / 10 },
      periodStats, nationalSupport: nationalSupportStats,
      overdueItems: processedOverdueItems,
      k2bStats, countTrend: countTrendList, averageMeasurementDays,
      revenueTrend: {
        yearly: yearlyRevenueList,
        monthly: monthlyComparisonList,
        comparisonYear, prevYear
      },
      officeRevenue: officeRevenueList, periodRevenue: periodRevenueList
    });

  } catch (error: any) {
    console.error("Dashboard API Error:", error);
    return NextResponse.json({ error: "API 오류", details: error.message }, { status: 500 });
  }
}
