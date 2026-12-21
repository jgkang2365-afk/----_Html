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
from urllib.parse import parse_qs, urlsplit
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


def check_portal_access(driver, observe=None):
    if getattr(driver, "_health_portal_failure", None):
        raise driver._health_portal_failure
    try:
        inspect_portal_access(driver, observe)
    except PortalFailure as error:
        driver._health_portal_failure = error
        raise


def inspect_portal_access(driver, observe=None):
    expected = urlsplit(LOOKUP_URL).netloc
    for entry in driver.get_log("performance"):
        message = json.loads(entry["message"])["message"]
        event = message.get("method")
        params = message.get("params", {})
        if observe is not None:
            observe(event, params)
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


def wait_for_portal(driver, seconds, condition, observe=None):
    def guarded(browser):
        check_portal_access(browser, observe)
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
PORTAL_SEARCH_ENDPOINT = "/api/portal24/bizV/p/VCPRA05001/selectApplicationResultList05"
PORTAL_YEAR_BUTTON = '#contents > article > .listSearch button[title="사업연도 선택"]'
PORTAL_RESULT_COLUMNS = ("gubun", "shmBizYr", "mesureHtCmmnCdCnstrcNm", "sportSttusNm")


LOOKUP_ROWS_JS = r"""
    const lookupRows = (root, visible) => {
      const grids = root.querySelectorAll("#applicateGrid");
      if (grids.length !== 1 || grids[0].tagName !== "TABLE") return [];
      return Array.from(grids[0].rows)
        .filter(row => !visible ||
          (row.getClientRects().length && getComputedStyle(row).visibility === "visible"))
        .map(row => Array.from(row.cells).filter(cell => cell.tagName === "TD")
          .map(cell => (visible ? cell.innerText : cell.textContent).replace(/\s+/g, " ").trim()))
        .filter(row => row.length);
    };
    const responseRows = html => {
      // Parse in an inert template. The response must carry the result grid.
      if (!/<\/table\s*>/i.test(html)) return [];
      const template = document.createElement("template");
      template.innerHTML = html;
      if (template.content.querySelector("script, iframe, [aria-busy='true']")) return [];
      return lookupRows(template.content, false);
    };
"""


def observe_lookup_requests(driver, button, fields, values, portal_search=None):
    """Observe the exact search request without reissuing it."""
    return driver.execute_script(LOOKUP_ROWS_JS + r"""
        const [button, fields, values, portalSearch] = arguments;
        const names = fields.map(field => field.name);
        const form = button.form;
        if (!portalSearch && (!form || fields.some(field => field.form !== form) ||
            names.some(name => !name) || new Set(names).size !== names.length)) return null;
        const endpoint = new URL(portalSearch?.endpoint ||
                                 button.getAttribute("formaction") || form.action, location.href);
        if (endpoint.origin !== location.origin) return null;

        const sameEndpoint = url => url.origin === endpoint.origin && url.pathname === endpoint.pathname;
        const expected = names.map((name, index) => [name, values[index]]);
        const accepts = (url, method, body) => {
          if (!armed || !sameEndpoint(url) || !["GET", "POST"].includes(method)) return false;
          if (portalSearch) {
            if (method !== "POST" || url.search || typeof body !== "string") return false;
            let posted;
            try { posted = JSON.parse(body); } catch { return false; }
            return posted && String(posted.page) === "1" &&
              Object.entries(portalSearch.fields).every(([name, value]) => posted[name] === value);
          }
          if (method === "POST" && body !== null && !(typeof body === "string" ||
              body instanceof URLSearchParams || body instanceof FormData)) return false;
          const posted = typeof body === "string" ? new URLSearchParams(body) : body;
          return expected.every(([name, value]) => {
            const found = [...url.searchParams.getAll(name), ...(posted?.getAll(name) || [])];
            return found.length === 1 && found[0] === value;
          });
        };
        let armed = false;
        const activate = event => { armed = event.isTrusted; };
        button.addEventListener("click", activate, {capture: true, once: true});
        const state = {matched: 0, rows: [], result: null, failure: null};

        const responseType = portalSearch ? /^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i :
                                            /^text\/html(?:\s*;|$)/i;
        const receive = (url, status, retry, type, readBody) => {
          if ([403, 429].includes(status) || (status === 503 && retry)) {
            state.failure = {status, retry};
          } else if ([502, 503, 504].includes(status)) {
            state.failure = {status, retry: null};
          } else if (sameEndpoint(new URL(url, location.href)) && status === 200 && responseType.test(type || "")) {
            Promise.resolve().then(readBody).then(body => {
              if (portalSearch) {
                const parsed = typeof body === "string" ? JSON.parse(body) : body;
                const payload = parsed?.payload;
                if (parsed?.result === "success" && Number.isSafeInteger(payload?.totalCount) &&
                    payload.totalCount >= 0 && Array.isArray(payload.resultList)) {
                  state.result = {
                    total: payload.totalCount,
                    rows: payload.resultList.map(row => portalSearch.columns.map(column => row?.[column]))
                  };
                }
              } else {
                state.rows = responseRows(body);
              }
            }).catch(() => {});
          }
        };

        const fetchOriginal = window.fetch;
        const fetchObserved = function(input, init) {
          const result = fetchOriginal.apply(this, arguments);
          if (armed) {
            const request = input instanceof Request ? input : null;
            const url = new URL(request ? request.url : input, location.href);
            const method = String(init?.method || request?.method || "GET").toUpperCase();
            // Do not consume a Request stream or mutate the original fetch.
            if ((!request || method === "GET" || init?.body != null) &&
                accepts(url, method, init?.body ?? null)) {
              state.matched++;
              void result.then(response => {
                const copy = response.clone();
                receive(copy.url, copy.status, copy.headers.get("retry-after"),
                        copy.headers.get("content-type"), () => copy.text());
              }).catch(() => {});
            }
          }
          return result;
        };

        const xhrOpen = XMLHttpRequest.prototype.open;
        const xhrSend = XMLHttpRequest.prototype.send;
        const requests = new WeakMap();
        const openObserved = function(method, url) {
          requests.set(this, [String(method).toUpperCase(), new URL(url, location.href)]);
          return xhrOpen.apply(this, arguments);
        };
        const sendObserved = function(body = null) {
          const request = requests.get(this);
          if (request && accepts(request[1], request[0], body)) {
            state.matched++;
            this.addEventListener("load", () => {
              receive(this.responseURL, this.status, this.getResponseHeader("Retry-After"),
                      this.getResponseHeader("Content-Type"),
                      () => this.responseType === "json" ? this.response : this.responseText);
            }, {once: true});
          }
          return xhrSend.apply(this, arguments);
        };
        window.fetch = fetchObserved;
        XMLHttpRequest.prototype.open = openObserved;
        XMLHttpRequest.prototype.send = sendObserved;
        state.stop = () => {
          button.removeEventListener("click", activate, true);
          if (window.fetch === fetchObserved) window.fetch = fetchOriginal;
          if (XMLHttpRequest.prototype.open === openObserved) XMLHttpRequest.prototype.open = xhrOpen;
          if (XMLHttpRequest.prototype.send === sendObserved) XMLHttpRequest.prototype.send = xhrSend;
          delete window.__nationalSupportLookup;
        };
        window.__nationalSupportLookup = state;
        return {endpoint: endpoint.href, expected, after: Date.now() / 1000};
    """, button, fields, values, portal_search)


def lookup_snapshot(driver):
    return driver.execute_script(LOOKUP_ROWS_JS + r"""
        const root = document.querySelector("#contents") || document.body;
        const observer = window.__nationalSupportLookup;
        const [columns] = arguments;
        const article = root?.querySelector("article");
        const displayed = node => node?.getClientRects().length && getComputedStyle(node).visibility === "visible";
        const cellRows = new Map();
        for (const cell of article?.querySelectorAll("#applicateGrid td[data-row-key][data-column-name]") || []) {
          const {rowKey, columnName} = cell.dataset;
          if (!displayed(cell) || !columns.includes(columnName)) continue;
          if (!cellRows.has(rowKey)) cellRows.set(rowKey, {});
          cellRows.get(rowKey)[columnName] = cell.innerText.trim();
        }
        const count = article?.querySelector(":scope > dl.result em");
        const empty = article?.querySelector(":scope > .empty > strong");
        return {
          origin: location.origin,
          url: location.href,
          document: performance.timeOrigin,
          ready: document.readyState === "complete",
          busy: !!root?.matches('[aria-busy="true"]') || !!root?.querySelector('[aria-busy="true"]'),
          rows: root ? lookupRows(root, true) : [],
          matched: observer?.matched || 0,
          response: observer?.rows || [],
          portalResult: observer?.result || null,
          portalScreen: {
            count: displayed(count) ? count.innerText.trim() : null,
            empty: !!displayed(empty) && empty.innerText.trim() === "검색 결과가 없습니다.",
            rows: [...cellRows.values()].map(row => columns.map(column => row[column] ?? null))
          },
          failure: observer?.failure || null
        };
    """, PORTAL_RESULT_COLUMNS)


class LookupDocumentResponse:
    """A native navigation has its own top-frame request and a new document."""
    def __init__(self, driver, contract):
        self.endpoint = urlsplit(contract["endpoint"])
        self.expected = dict(contract["expected"])
        self.after = contract["after"]
        self.requests = {}
        self.frame = None
        try:
            driver.execute_cdp_cmd("Network.enable", {})
            self.frame = driver.execute_cdp_cmd("Page.getFrameTree", {})["frameTree"]["frame"]["id"]
        except WebDriverException:
            pass

    def observe(self, event, params):
        request_id = params.get("requestId")
        if event == "Network.requestWillBeSent" and params.get("type") == "Document":
            self.requests.pop(request_id, None)
            if not self.frame or params.get("frameId") != self.frame or params.get("wallTime", 0) < self.after:
                return
            request = params["request"]
            address = urlsplit(request["url"])
            if (address.scheme, address.netloc, address.path) != (self.endpoint.scheme, self.endpoint.netloc, self.endpoint.path):
                return
            fields = parse_qs(address.query, keep_blank_values=True)
            if request["method"] == "POST":
                for name, values in parse_qs(request.get("postData", ""), keep_blank_values=True).items():
                    fields.setdefault(name, []).extend(values)
            if request["method"] in ("GET", "POST") and all(fields.get(key) == [value] for key, value in self.expected.items()):
                self.requests[request_id] = {"url": request["url"], "html": False, "complete": False}
        elif request_id in self.requests:
            request = self.requests[request_id]
            if event == "Network.responseReceived":
                response = params["response"]
                request["html"] = (params.get("type") == "Document" and response.get("url") == request["url"]
                                   and response.get("status") == 200 and response.get("mimeType") == "text/html")
            elif event == "Network.loadingFinished":
                request["complete"] = True
            elif event == "Network.loadingFailed":
                self.requests.pop(request_id)

    def completed_rows(self, driver, url):
        matches = [rid for rid, request in self.requests.items()
                   if request["url"] == url and request["html"] and request["complete"]]
        if len(matches) != 1:
            return []
        try:
            result = driver.execute_cdp_cmd("Network.getResponseBody", {"requestId": matches[0]})
        except WebDriverException:
            return []
        if result["base64Encoded"]:
            return []
        return driver.execute_script(LOOKUP_ROWS_JS + "return responseRows(arguments[0]);", result["body"])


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
    if explicit_empty:
        return "NO_RESULT"
    if not exact_outcomes:
        raise PortalFailure("site_unavailable", "완료된 공단 결과에서 요청 연도·주기의 신청 여부를 확인하지 못했습니다.")
    return classify_lookup_candidates(candidates)


def select_portal_search_year(driver, year):
    if not re.fullmatch(r"20\d{2}", year):
        raise PortalFailure("site_unavailable", "공단에서 조회할 사업연도를 확인할 수 없습니다.")

    year_button = wait_for_portal(driver, 12, EC.element_to_be_clickable((By.CSS_SELECTOR, PORTAL_YEAR_BUTTON)))
    label = f"{year}년"
    selected_year = rf"^{label}(?:\s*\(열기\)|\s*\(닫기\))?$"
    if re.fullmatch(selected_year, year_button.text.strip()):
        return

    year_button.click()
    options = (By.XPATH, f'//*[@id="contents"]/article/div[1]/div/figure[2]//button[normalize-space(.)="{label}"]')
    try:
        option = wait_for_portal(driver, 8, EC.element_to_be_clickable(options))
        option.click()
        wait_for_portal(driver, 8, lambda browser: re.fullmatch(
            selected_year, browser.find_element(By.CSS_SELECTOR, PORTAL_YEAR_BUTTON).text.strip()
        ))
    except TimeoutException as error:
        raise PortalFailure("site_unavailable", "공단에서 요청 사업연도를 선택할 수 없습니다.") from error


def completed_portal_result(response, screen, previous_screen, year, period):
    total, records = response["total"], response["rows"]
    # A partial page or an unreflected response cannot establish an outcome.
    if total != len(records) or screen == previous_screen:
        return None
    if total == 0:
        return ([], True) if screen["empty"] and not screen["rows"] and screen["count"] is None else None

    def measurement_statuses(rows):
        return sorted(
            str(status or "").strip()
            for kind, biz_year, half, status in rows
            if kind == "측정" and str(biz_year).strip().removesuffix("년") == year and half == period
        )

    if screen["empty"] or (screen["count"] or "").replace(",", "") != str(total):
        return None
    statuses = measurement_statuses(records)
    if not statuses:
        raise PortalFailure("site_unavailable", "완료된 공단 결과에서 요청 연도·주기의 신청 여부를 확인하지 못했습니다.")
    if measurement_statuses(screen["rows"]) != statuses:
        return None
    return ([[year, period, status] for status in statuses], False)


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

    button = driver.find_element(By.XPATH, '//*[@id="contents"]/article/div[1]/button')
    fields = [business_field, representative_field, commencement_field]
    values = [sanjae, representative, commencement]
    portal_search = None
    if button.text.strip() == "검색" and [field.get_dom_attribute("title") for field in fields] == [
        "사업장관리번호", "대표자", "사업장 개시번호"
    ]:
        select_portal_search_year(driver, year)
        portal_search = {
            "endpoint": PORTAL_SEARCH_ENDPOINT,
            "columns": PORTAL_RESULT_COLUMNS,
            "fields": dict(zip(("bplcMngNo", "bplcRprsvNm", "bplcStrtNo", "bizYear"), [*values, year])),
        }

    previous = lookup_snapshot(driver)
    contract = observe_lookup_requests(driver, button, fields, values, portal_search)
    if contract is None:
        raise PortalFailure("site_unavailable", "공단 조회 양식의 입력과 응답을 연결할 수 없습니다.")
    navigation = None if portal_search else LookupDocumentResponse(driver, contract)
    check_portal_access(driver)  # Only collect navigation requests after the click.
    button.click()
    observed_response = False

    def completed_result(browser):
        nonlocal observed_response
        current = lookup_snapshot(browser)
        if current["origin"] != previous["origin"]:
            raise PortalFailure("site_unavailable", "조회 결과가 공단 주소에서 열리지 않았습니다.")
        if current["failure"]:
            status, retry = current["failure"]["status"], current["failure"]["retry"]
            if status in (403, 429) or (status == 503 and retry):
                raise PortalFailure("portal_restricted", f"공단 HTTP {status} 접근 제한", retry)
            raise PortalFailure("site_unavailable", f"공단 HTTP {status} 응답 오류")
        same_document = current["document"] == previous["document"]
        if portal_search:
            response = current["portalResult"] if same_document and current["matched"] == 1 else None
            if response is None:
                return False
            observed_response = True
            if current["busy"]:
                return False
            return completed_portal_result(response, current["portalScreen"], previous["portalScreen"], year, period)
        if same_document:
            response = current["response"] if current["matched"] == 1 else []
        else:
            response = navigation.completed_rows(browser, current["url"]) if current["ready"] else []
        if not response:
            return False
        observed_response = True
        if current["busy"] or current["rows"] != response or (same_document and response == previous["rows"]):
            return False
        return response, False

    try:
        rows, explicit_empty = wait_for_portal(driver, 12, completed_result, navigation.observe if navigation else None)
    except TimeoutException as error:
        message = ("완료된 공단 응답과 화면의 조회 결과가 일치하지 않습니다." if observed_response
                   else "이번 공단 조회가 완료됐음을 확인할 수 없습니다.")
        raise PortalFailure("site_unavailable", message) from error
    driver.execute_script("window.__nationalSupportLookup?.stop();")
    check_portal_access(driver)
    result = classify_lookup_presentation(rows, explicit_empty, year, period)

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
