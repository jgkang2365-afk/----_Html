# -*- coding: utf-8 -*-
"""건강디딤돌 업체 단위 조회·신청 통합 CLI.

업체 한 건마다 WebDriver를 한 번만 생성하고, 같은 Chrome 세션에서 조회 후
명확한 미신청 상태(NO_RESULT)일 때만 신청을 이어서 처리합니다.
"""

import argparse
import importlib.util
import json
import os
import re
import shutil
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit
from selenium.common.exceptions import TimeoutException, WebDriverException

from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.chrome.service import Service
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait
from selenium.webdriver.support.events import AbstractEventListener, EventFiringWebDriver
from webdriver_manager.chrome import ChromeDriverManager


LOOKUP_URL = (
    "https://portal.kosha.or.kr/business-apply-search/"
    "health-support/step-stone/cont/sub1"
)
APPLICATION_URL = (
    "https://portal.kosha.or.kr/business-apply-search/"
    "health-support/step-stone/info"
)
profile_dir = None


def print_log(message):
    timestamp = time.strftime("%Y-%m-%d %H:%M:%S")
    sys.stderr.write(f"[{timestamp}] {message}\n")
    sys.stderr.flush()


def worker_boundary(event):
    """Synchronously ask the local Node worker before a sensitive GUI boundary."""
    print(json.dumps({"event": event}, ensure_ascii=False), flush=True)
    try:
        response = json.loads(sys.stdin.readline() or "{}")
    except json.JSONDecodeError:
        response = {}
    return response


def normalize_representative(value):
    # 건강디딤돌 전용 값은 사용자 저장 구조를 보존한다.
    return str(value or "").strip()


def classify_lookup_candidates(candidates):
    exact_match_found = False
    for has_year, has_period, result_status in candidates:
        if not (has_year and has_period):
            continue
        exact_match_found = True
        if result_status:
            return result_status
    return "STANDBY" if exact_match_found else "NO_RESULT"


class PortalFailure(RuntimeError):
    def __init__(self, kind, message, retry_after=None):
        super().__init__(message)
        self.kind = kind
        self.retry_after = retry_after


def configure_portal_urls():
    global LOOKUP_URL, APPLICATION_URL
    mock_origin = os.getenv("NATIONAL_SUPPORT_MOCK_ORIGIN")
    if os.getenv("NEXT_PUBLIC_APP_ENV") == "local" and not mock_origin:
        raise PortalFailure("local_failure", "로컬 모의 공단 주소가 필요합니다.")
    if not mock_origin:
        return
    try:
        origin = urlsplit(mock_origin)
        valid = (
            os.getenv("NEXT_PUBLIC_APP_ENV") == "local"
            and origin.scheme == "http" and origin.hostname == "127.0.0.1"
            and origin.port and not origin.username and not origin.password
            and origin.path in ("", "/") and not origin.query and not origin.fragment
        )
    except ValueError:
        valid = False
    if not valid:
        raise PortalFailure("local_failure", "모의 공단은 명시된 로컬 127.0.0.1 주소여야 합니다.")
    LOOKUP_URL = mock_origin.rstrip("/") + urlsplit(LOOKUP_URL).path
    APPLICATION_URL = mock_origin.rstrip("/") + urlsplit(APPLICATION_URL).path


def check_portal_access(driver):
    if getattr(driver, "_health_portal_failure", None):
        raise driver._health_portal_failure
    try:
        inspect_portal_access(driver)
    except PortalFailure as error:
        driver._health_portal_failure = error
        raise


def inspect_portal_access(driver):
    expected = urlsplit(LOOKUP_URL).netloc
    for entry in driver.get_log("performance"):
        message = json.loads(entry["message"])["message"]
        event = message.get("method")
        params = message.get("params", {})
        if event != "Network.responseReceived":
            continue
        response = params["response"]
        if urlsplit(response.get("url", "")).netloc != expected:
            continue
        status = response.get("status")
        headers = {name.lower(): value for name, value in response.get("headers", {}).items()}
        retry_after = headers.get("retry-after")
        if status in (403, 429) or (status == 503 and retry_after):
            raise PortalFailure("portal_restricted", f"공단 HTTP {int(status)} 접근 제한",
                                str(retry_after) if retry_after is not None else None)
        if params.get("type") not in ("Document", "XHR", "Fetch"):
            continue
        if status in (502, 503, 504):
            raise PortalFailure("site_unavailable", f"공단 HTTP {int(status)} 응답 오류")
    body = driver.find_elements(By.TAG_NAME, "body")
    if body and re.search(r"IP\s*(?:접근|접속)\s*(?:제한|차단)|요청\s*(?:횟수|한도)\s*초과|too many requests",
                          body[0].text, re.IGNORECASE):
        raise PortalFailure("portal_restricted", "공단 페이지에서 접근 제한을 확인했습니다.")


class PortalInteractionGuard(AbstractEventListener):
    def before_find(self, by, value, driver):
        check_portal_access(driver)

    def before_click(self, element, driver):
        check_portal_access(driver)

    def before_execute_script(self, script, driver):
        check_portal_access(driver)


def wait_for_portal(driver, seconds, condition):
    def guarded(browser):
        check_portal_access(browser)
        return condition(browser)
    return WebDriverWait(driver, seconds).until(guarded)


def portal_get(driver, url):
    try:
        driver.get(url)
    except (TimeoutException, WebDriverException) as error:
        if isinstance(error, TimeoutException) or any(code in str(error) for code in (
            "ERR_NAME_NOT_RESOLVED", "ERR_CONNECTION", "ERR_INTERNET_DISCONNECTED", "ERR_TIMED_OUT",
        )):
            raise PortalFailure("site_unavailable", "공단 페이지에 연결할 수 없습니다.") from error
        raise PortalFailure("local_failure", "로컬 브라우저 연결이 중단되었습니다.") from error
    check_portal_access(driver)


def create_driver():
    global profile_dir
    options = Options()
    options.set_capability("goog:loggingPrefs", {"performance": "ALL"})
    if os.getenv("NATIONAL_SUPPORT_MOCK_ORIGIN"):
        # Restrict even a fixture redirect or subresource to loopback DNS.
        options.add_argument("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1")
        options.add_argument("--no-proxy-server")
    headless = os.getenv("NATIONAL_SUPPORT_HEADLESS", "false").strip().lower() in (
        "1", "true", "yes", "y",
    )
    if headless:
        options.add_argument("--headless=new")
    profile_dir = tempfile.mkdtemp(prefix="national-support-flow-")
    options.add_argument(f"--user-data-dir={profile_dir}")
    for argument in (
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--disable-extensions",
        "--disable-popup-blocking",
        "--disable-notifications",
        "--disable-background-networking",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-features=Translate,MediaRouter,OptimizationHints",
        "--remote-debugging-pipe",
        "--window-size=1920,1080",
        "--log-level=3",
    ):
        options.add_argument(argument)
    options.add_experimental_option("excludeSwitches", ["enable-automation", "enable-logging"])
    options.add_experimental_option("useAutomationExtension", False)
    options.add_argument(
        "user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    )
    driver_executable = os.getenv("NATIONAL_SUPPORT_CHROMEDRIVER")
    if os.getenv("NATIONAL_SUPPORT_MOCK_ORIGIN") and not driver_executable:
        raise PortalFailure("local_failure", "모의 공단 시험에는 로컬 ChromeDriver 경로가 필요합니다.")
    service_args = ["--disable-build-check"] if os.getenv("NATIONAL_SUPPORT_MOCK_ORIGIN") else []
    driver = webdriver.Chrome(service=Service(driver_executable or ChromeDriverManager().install(),
                                               service_args=service_args), options=options)
    driver.set_page_load_timeout(30)
    return driver


def cleanup_profile():
    global profile_dir
    if profile_dir:
        shutil.rmtree(profile_dir, ignore_errors=True)
        profile_dir = None


EMPTY_LOOKUP_TEXT = re.compile(r"조회된\s*내역이\s*없습니다\.?")
LOOKUP_PERIODS = ("상반기", "하반기", "1분기", "2분기", "3분기", "4분기")


def lookup_snapshot(driver):
    snapshot = driver.execute_script("""
        const root = document.querySelector("#contents") || document.body;
        const rows = Array.from(document.querySelectorAll("#applicateGrid tr"))
          .filter(row => row.getClientRects().length && getComputedStyle(row).visibility === "visible")
          .map(row => Array.from(row.cells).filter(cell => cell.tagName === "TD")
            .map(cell => cell.innerText.trim()));
        return {
          origin: location.origin,
          document: performance.timeOrigin,
          busy: document.readyState === "loading" || !!root?.querySelector('[aria-busy="true"]'),
          rows: rows.filter(row => row.length),
          lines: (root?.innerText || "").split(/\\r?\\n/)
        };
    """)
    snapshot["empty"] = any(EMPTY_LOOKUP_TEXT.fullmatch(line.strip()) for line in snapshot.pop("lines"))
    return snapshot


def classify_lookup_presentation(rows, explicit_empty, year, period):
    candidates = []
    for texts in rows:
        if len(texts) == 1 and EMPTY_LOOKUP_TEXT.fullmatch(texts[0]):
            explicit_empty = True
            continue
        years = [value for value in texts if re.fullmatch(r"20\d{2}", value)]
        periods = [value for value in texts if value in LOOKUP_PERIODS]
        if len(texts) < 3 or len(years) != 1 or len(periods) != 1:
            raise PortalFailure("site_unavailable", "공단 결과 표의 연도·주기를 해석할 수 없습니다.")
        eligible = any(re.fullmatch(r"(?:지원\s*)?대상", value) for value in texts)
        ineligible = any(re.fullmatch(r"(?:지원\s*)?비대상", value) for value in texts)
        if eligible and ineligible:
            raise PortalFailure("site_unavailable", "공단 결과 표의 지원 여부가 서로 충돌합니다.")
        result_status = "NON_SUPPORT" if ineligible else "SUPPORT" if eligible else None
        candidates.append((years[0] == year, periods[0] == period, result_status))

    exact_outcomes = {status for has_year, has_period, status in candidates if has_year and has_period}
    if (explicit_empty and candidates) or len(exact_outcomes) > 1:
        raise PortalFailure("site_unavailable", "공단 결과 표의 조회 결과가 서로 충돌합니다.")
    if not explicit_empty and not candidates:
        raise PortalFailure("site_unavailable", "공단에서 확인 가능한 신청 내역이 표시되지 않았습니다.")
    return classify_lookup_candidates(candidates)


def lookup_with_driver(driver, sanjae, commencement, representative, year, period):
    sanjae = re.sub(r"\D", "", str(sanjae or ""))
    commencement = re.sub(r"\D", "", str(commencement or ""))
    representative = normalize_representative(representative)
    year = str(year or "").strip()
    period = str(period or "").strip()

    print_log(f"건강디딤돌 결과 조회 시작: 연도={year}, 주기={period}")
    if not worker_boundary("lookup_start").get("allow"):
        raise PortalFailure("skipped", "최신 원천 또는 자동 조회 예약이 변경되어 조회하지 않았습니다.")
    portal_get(driver, LOOKUP_URL)
    wait_for_portal(driver, 15,
        EC.presence_of_element_located(
            (By.XPATH, '//*[@id="contents"]/article/div[1]/div/figure[1]/div/input')
        )
    )

    business_field = driver.find_element(
        By.XPATH, '//*[@id="contents"]/article/div[1]/div/figure[1]/div/input'
    )
    business_field.clear()
    business_field.send_keys(sanjae)

    representative_field = driver.find_element(
        By.XPATH, '//*[@id="contents"]/article/div[1]/div/figure[3]/div/input'
    )
    representative_field.clear()
    representative_field.send_keys(representative)

    commencement_field = driver.find_element(
        By.CSS_SELECTOR,
        '#contents > article > div.listSearch > div > figure:nth-child(4) > div > input[type=text]',
    )
    commencement_field.clear()
    commencement_field.send_keys(commencement)

    previous = lookup_snapshot(driver)
    driver.find_element(By.XPATH, '//*[@id="contents"]/article/div[1]/button').click()
    observed = None

    def fresh_result(browser):
        nonlocal observed
        current = lookup_snapshot(browser)
        if current["origin"] != previous["origin"]:
            raise PortalFailure("site_unavailable", "조회 결과가 공단 주소에서 열리지 않았습니다.")
        if current["busy"] or not (current["rows"] or current["empty"]):
            observed = None
            return False
        # A presentation left over from before the click is never a result for
        # these inputs, even if a successful request appears in Chrome's log.
        same_document = current["document"] == previous["document"]
        rows_changed = current["rows"] and current["rows"] != previous["rows"]
        newly_empty = current["empty"] and not previous["empty"]
        if same_document and not (rows_changed or newly_empty):
            observed = None
            return False
        # Wait for two matching observations so a result being rendered can settle.
        if current != observed:
            observed = current
            return False
        return current

    try:
        presentation = wait_for_portal(driver, 12, fresh_result)
    except TimeoutException as error:
        raise PortalFailure("site_unavailable", "정상 조회 결과 화면을 확인할 수 없습니다.") from error
    result = classify_lookup_presentation(presentation["rows"], presentation["empty"], year, period)

    print_log(f"건강디딤돌 결과 조회 판정: {result}")
    return result


def load_legacy_automation():
    script_path = Path(__file__).resolve().parent.parent / "건강디딤돌_접수_자동화.py"
    spec = importlib.util.spec_from_file_location("health_program_automation_flow", script_path)
    if spec is None or spec.loader is None:
        raise RuntimeError("건강디딤돌 신청 자동화 모듈을 불러올 수 없습니다.")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.HealthProgramAutomation


def apply_with_driver(
    driver,
    sanjae,
    commencement,
    representative,
    contact_name,
    contact_phone,
    year,
    period,
):
    requested_year = str(year or "").strip()
    if requested_year != str(datetime.now().year):
        return "YEAR_CHECK_REQUIRED"
    if not str(contact_name or "").strip():
        raise ValueError("자동 신청 담당자명이 없습니다.")
    phone_digits = re.sub(r"\D", "", str(contact_phone or ""))
    if not re.fullmatch(r"010\d{7,8}", phone_digits):
        raise ValueError("자동 신청 담당자 휴대전화는 010 번호여야 합니다.")

    automation_class = load_legacy_automation()
    automation = automation_class.__new__(automation_class)
    automation.driver = EventFiringWebDriver(driver, PortalInteractionGuard())
    automation.update_progress = print_log
    automation.single_application_session = True
    reply = worker_boundary("journal_guard_before_apply")
    if not reply.get("allow"):
        return {"JOURNAL_REGISTERED": "JOURNAL_REGISTERED_SKIP", "TARGET_STATUS": "TARGET_STATUS_SKIP",
                "INFO_CHANGED": "APPLICATION_INFO_CHANGED_SKIP"}.get(reply.get("reason"), "GUARD_ERROR")
    portal_get(driver, APPLICATION_URL)
    def guarded_worker_boundary(event):
        check_portal_access(driver)
        return worker_boundary(event)
    automation.before_final_apply = lambda: guarded_worker_boundary("journal_guard_before_apply")
    automation.mark_effect_started = lambda: guarded_worker_boundary("effect_started")
    legacy_result = automation._process_application(
        0,
        re.sub(r"\D", "", str(sanjae or "")),
        re.sub(r"\D", "", str(commencement or "")),
        normalize_representative(representative),
        "",
        str(contact_name).strip(),
        str(contact_phone).strip(),
        APPLICATION_URL,
        str(period or "").strip(),
        requested_year,
    )
    check_portal_access(driver)
    return {
        "OK": "APPLIED",
        "OVER_50": "OVER_50",
        "NO_INFO": "NO_EMPLOYEE_INFO",
        "EMPLOYEE_CHECK_FAILED": "EMPLOYEE_CHECK_FAILED",
        "YEAR_CHECK_REQUIRED": "YEAR_CHECK_REQUIRED",
        "APPLY_RESULT_UNKNOWN": "APPLY_RESULT_UNKNOWN",
        "JOURNAL_REGISTERED_SKIP": "JOURNAL_REGISTERED_SKIP",
        "TARGET_STATUS_SKIP": "TARGET_STATUS_SKIP",
        "APPLICATION_INFO_CHANGED_SKIP": "APPLICATION_INFO_CHANGED_SKIP",
        "GUARD_ERROR": "GUARD_ERROR",
        "ALREADY_APPLIED": "ALREADY_APPLIED",
    }.get(legacy_result, "FAIL")


def execute_flow(
    sanjae,
    commencement,
    representative,
    contact_name,
    contact_phone,
    year,
    period,
    lookup_only=False,
):
    driver = None
    try:
        configure_portal_urls()
        try:
            driver = create_driver()
        except PortalFailure:
            raise
        except Exception as error:
            raise PortalFailure("local_failure", "로컬 건강디딤돌 브라우저를 시작할 수 없습니다.") from error

        lookup_result = lookup_with_driver(
            driver,
            sanjae,
            commencement,
            representative,
            year,
            period,
        )

        if lookup_result == "NO_RESULT" and not lookup_only:
            application_result = apply_with_driver(
                driver,
                sanjae,
                commencement,
                representative,
                contact_name,
                contact_phone,
                year,
                period,
            )
            return {
                "status": "SUCCESS",
                "result": application_result,
                "stage": "application",
                "lookup_result": lookup_result,
            }

        return {
            "status": "SUCCESS",
            "result": lookup_result,
            "stage": "lookup",
        }
    except PortalFailure:
        raise
    except (TimeoutException, WebDriverException) as error:
        if driver:
            check_portal_access(driver)
        kind = "site_unavailable" if isinstance(error, TimeoutException) else "local_failure"
        detail = f"{type(error).__name__}. {error.msg}" if os.getenv("NATIONAL_SUPPORT_MOCK_ORIGIN") else type(error).__name__
        raise PortalFailure(kind, f"건강디딤돌 브라우저가 정상 응답을 확인하지 못했습니다. {detail}") from error
    finally:
        if driver:
            try:
                driver.quit()
            except Exception:
                pass
        cleanup_profile()


def main():
    parser = argparse.ArgumentParser(description="건강디딤돌 업체 단위 조회·신청 통합 자동화")
    parser.add_argument("--sanjae", required=True)
    parser.add_argument("--commencement", required=True)
    parser.add_argument("--representative", required=True)
    parser.add_argument("--contact_name", required=True)
    parser.add_argument("--contact_phone", required=True)
    parser.add_argument("--period", required=True)
    parser.add_argument("--year", required=True)
    parser.add_argument("--lookup-only", action="store_true")
    args = parser.parse_args()

    try:
        result = execute_flow(
            args.sanjae,
            args.commencement,
            args.representative,
            args.contact_name,
            args.contact_phone,
            args.year,
            args.period,
            args.lookup_only,
        )
        print(json.dumps(result, ensure_ascii=False))
    except PortalFailure as error:
        print(json.dumps({"status": "ERROR", "message": str(error),
                          "failure_kind": error.kind, "retry_after": error.retry_after}, ensure_ascii=False))
        raise SystemExit(1)
    except Exception as error:
        print_log(f"건강디딤돌 통합 자동화 오류: {error}")
        print(json.dumps({"status": "ERROR", "message": str(error), "failure_kind": "local_failure"}, ensure_ascii=False))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
