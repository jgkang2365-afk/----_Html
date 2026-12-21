"""Exercise the lookup and application boundary in Chrome against loopback only."""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
from threading import Thread
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scratch"))
import national_support_flow_cli as flow


FIELDS = {"sanjae": ["10000000001"], "representative": ["합성대표"], "commencement": ["00000000000"]}


def grid(*rows):
    return '<table id="applicateGrid">' + "".join(
        "<tr>" + "".join(f"<td>{text}</td>" for text in row) + "</tr>" for row in rows
    ) + "</table>"


SUPPORT = grid(("2026", "하반기", "대상"))
NON_SUPPORT = grid(("2026", "하반기", "비대상"))
STANDBY = grid(("2026", "하반기", "심사중"))
OTHER_PERIOD = grid(("2026", "상반기", "대상"))
NONE = grid(("조회된 내역이 없습니다.",))
TRANSIENT = {"transient-support": SUPPORT, "transient-non-support": NON_SUPPORT, "transient-standby": STANDBY}
BODY = {
    "table": SUPPORT, "non-support": NON_SUPPORT, "standby": STANDBY, "other-period": OTHER_PERIOD,
    "empty": NONE, "navigation": SUPPORT, "navigation-empty": NONE, "delay": NONE, "xhr": NONE,
    "no-completion": NONE, "unrelated": NONE, "wrong-input": NONE, "accepted": NONE, "busy-response": NONE,
    "stale-table": SUPPORT, "stale-empty": NONE, "blank": "", "partial-http": NONE,
    "malformed": grid(("알 수 없음", "대상")),
    "conflict": grid(("2026", "하반기", "대상"), ("2026", "하반기", "비대상")),
    "render-lag": SUPPORT, "mismatched-screen": SUPPORT, "missing-result": NONE,
    **TRANSIENT,
}


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        address = urlsplit(self.path)
        mode = self.server.mode
        if address.path == "/favicon.ico":
            self.send_error(404)
            return
        if address.path in ("/result", "/unrelated"):
            self.send_result(parse_qs(address.query))
            return

        if mode.startswith("portal-"):
            self.portal_page(mode)
            return

        initial = {"stale-table": SUPPORT, "stale-empty": NONE}.get(mode, "")
        button = '<button type="submit">조회</button>' if mode.startswith("navigation") else (
            '<button type="button" onclick="lookup(this.form)">조회</button>'
        )
        script = """
            function lookup(form) {
              const mode = MODE;
              const result = document.querySelector('#result');
              const parameters = new URLSearchParams(new FormData(form));
              const show = html => { result.innerHTML = html; };
              if (mode === 'no-completion') {
                setTimeout(() => show(EMPTY), 600);
                return;
              }
              if (mode === 'xhr') {
                const xhr = new XMLHttpRequest();
                xhr.open('POST', form.action);
                xhr.onload = () => show(xhr.responseText);
                xhr.send(parameters);
                return;
              }
              if (mode.startsWith('transient-') || ['unrelated', 'render-lag', 'mismatched-screen'].includes(mode)) {
                show(EMPTY);
              }
              if (mode === 'unrelated') {
                fetch('/unrelated?' + parameters).then(r => r.text()).then(show);
                return;
              }
              if (mode === 'wrong-input') parameters.set('sanjae', '10000000002');
              fetch(form.action + '?' + parameters).then(r => r.text()).then(html => {
                if (mode === 'render-lag') setTimeout(() => show(html), 2100);
                else if (mode !== 'mismatched-screen' && mode !== 'missing-result') show(html);
              }).catch(() => {});
            }
        """.replace("MODE", json.dumps(mode)).replace("EMPTY", json.dumps(NONE))
        self.html(
            '<form action="/result"><main id="contents"><article><div class="listSearch"><div>'
            '<figure><div><input name="sanjae"></div></figure><figure></figure>'
            '<figure><div><input name="representative"></div></figure>'
            '<figure><div><input name="commencement" type="text"></div></figure></div>'
            + button + f'</div><div id="result">{initial}</div></article></main></form><script>{script}</script>'
        )

    def portal_page(self, mode):
        # The public page uses unnamed Vue inputs, a custom year selector, and a DIV-based grid.
        script = """
            let year = '2026';
            const mode = MODE;
            const columns = COLUMNS;
            const grid = document.querySelector('#applicateGrid');
            const count = document.querySelector('dl.result');
            const empty = document.querySelector('article > .empty');
            function paint(payload) {
              const {totalCount, resultList} = payload;
              count.hidden = !totalCount;
              empty.hidden = !!totalCount;
              grid.hidden = !totalCount;
              count.querySelector('em').textContent = totalCount;
              grid.querySelector('tbody').innerHTML = resultList.map((row, rowKey) =>
                '<tr>' + columns.map(key => '<td data-column-name="' + key + '" data-row-key="' + rowKey +
                  '">' + (row[key] ?? '') + '</td>').join('') + '</tr>').join('');
            }
            document.querySelector('[title="사업연도 선택"]').onclick = () => {
              document.querySelector('#years').hidden = false;
            };
            document.querySelector('#years button').onclick = () => {
              year = '2025';
              document.querySelector('#years').hidden = true;
              document.querySelector('[title="사업연도 선택"]').innerText = year + '년(열기)';
            };
            function search() {
              const field = title => document.querySelector('input[title="' + title + '"]').value;
              const body = JSON.stringify({
                bizYear: mode === 'portal-wrong-year' ? '2025' : year,
                bplcMngNo: field('사업장관리번호'), bplcRprsvNm: field('대표자'),
                bplcStrtNo: field('사업장 개시번호'), page: 1
              });
              if (mode === 'portal-transient') paint({totalCount: 0, resultList: []});
              const request = new XMLHttpRequest();
              request.open('POST', mode === 'portal-unrelated' ? '/portal-unrelated' : ENDPOINT);
              if (mode === 'portal-empty') request.responseType = 'json';
              request.setRequestHeader('Content-Type', 'application/json');
              request.onload = () => {
                if (request.status !== 200) return;
                const data = request.responseType ? request.response : JSON.parse(request.responseText);
                if (!data?.payload) return;
                if (mode === 'portal-mismatch') data.payload.resultList[0].sportSttusNm = '비대상';
                paint(data.payload);
              };
              request.send(body);
            }
        """
        script = (script.replace("MODE", json.dumps(mode))
                  .replace("COLUMNS", json.dumps(flow.PORTAL_RESULT_COLUMNS))
                  .replace("ENDPOINT", json.dumps(flow.PORTAL_SEARCH_ENDPOINT)))
        self.html(
            '<section id="contents"><article><div class="listSearch"><div>'
            '<figure><div><input type="text" title="사업장관리번호"></div></figure>'
            '<figure><div><button type="button" title="사업연도 선택">2026년(열기)</button>'
            '<ul id="years" hidden><li><button type="button">2025년</button></li></ul></div></figure>'
            '<figure><div><input type="text" title="대표자"></div></figure>'
            '<figure><div><input type="text" title="사업장 개시번호"></div></figure></div>'
            '<button type="button" onclick="search()">검색</button></div>'
            '<dl class="result" hidden><dd><em>0</em></dd></dl>'
            '<div class="empty" hidden><strong>검색 결과가 없습니다.</strong></div>'
            '<div id="applicateGrid" hidden><table><tbody></tbody></table></div></article></section>'
            '<script>' + script + '</script>'
        )

    def send_portal_result(self):
        mode = self.server.mode
        self.server.portal_searches += 1
        bplc = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        year = "2025" if mode in ("portal-year", "portal-wrong-year") else "2026"
        if bplc != {
            "bizYear": year, "bplcMngNo": FIELDS["sanjae"][0], "bplcRprsvNm": FIELDS["representative"][0],
            "bplcStrtNo": FIELDS["commencement"][0], "page": 1,
        }:
            self.send_error(400)
            return
        if mode == "portal-429":
            self.html("restricted", 429)
            return
        if mode == "portal-transient":
            time.sleep(2.2)
        if mode in ("portal-empty", "portal-wrong-year", "portal-unrelated"):
            records = []
        else:
            status = {"portal-non-support": "비대상", "portal-standby": "미확정"}.get(mode, "대상")
            records = [{
                "gubun": "측정", "shmBizYr": year,
                "mesureHtCmmnCdCnstrcNm": "상반기" if mode == "portal-other-period" else "하반기",
                "sportSttusNm": status,
            }]
        response = {
            "result": "failure" if mode == "portal-failed-envelope" else "success",
            "payload": {"totalCount": 2 if mode == "portal-partial" else len(records), "resultList": records},
        }
        raw = json.dumps(response, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        if self.path == "/apply-probe":
            self.server.submissions += 1
            self.html("accepted")
        elif self.path in (flow.PORTAL_SEARCH_ENDPOINT, "/portal-unrelated"):
            self.send_portal_result()
        elif self.path == "/result":
            self.send_result(parse_qs(self.rfile.read(int(self.headers["Content-Length"])).decode()))
        else:
            self.send_error(404)

    def send_result(self, fields):
        mode = self.server.mode
        expected = {**FIELDS, "sanjae": ["10000000002"]} if mode == "wrong-input" else FIELDS
        if fields != expected:
            self.send_error(400)
            return
        if mode in ("403", "429"):
            self.html("restricted", int(mode))
            return
        body = BODY[mode]
        if mode in TRANSIENT or mode == "delay":
            time.sleep(2.2)
        if mode.startswith("navigation"):
            body = f'<main id="contents">{body}</main>'
        if mode == "busy-response":
            body = '<div aria-busy="true">' + body + "</div>"
        self.html(body, 202 if mode == "accepted" else 200, incomplete=mode == "partial-http")

    def html(self, body, status=200, incomplete=False):
        data = ("<!doctype html>" + body).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data) + (50 if incomplete else 0)))
        if status == 429:
            self.send_header("Retry-After", "120")
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *_):
        pass


class PortalFixtures(unittest.TestCase):
    def test_lookup_presentations(self):
        with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
            server.submissions = 0
            server.portal_searches = 0
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            origin = f"http://127.0.0.1:{server.server_port}"

            def mock_application(browser, *_):
                status = browser.execute_async_script(
                    "const done = arguments[1]; fetch(arguments[0], {method:'POST'})"
                    ".then(response => done(response.status), () => done(0));", origin + "/apply-probe",
                )
                self.assertEqual(status, 200)
                return "APPLIED"

            def run_case(browser, mode, expected, submissions=0, reason=None):
                server.mode = mode
                before = server.submissions
                searches_before = server.portal_searches
                get_log = browser.get_log
                payload = (
                    FIELDS["sanjae"][0], FIELDS["commencement"][0], FIELDS["representative"][0],
                    "합성담당", "01098765432", 2025 if mode == "portal-year" else 2026, "하반기",
                )

                def filtered_log(kind):
                    # Comparable browsers can miss positive performance-log events.
                    return [entry for entry in get_log(kind) if
                            json.loads(entry["message"])["message"]["method"] != "Network.loadingFinished"]

                with (patch.object(flow, "create_driver", return_value=browser),
                      patch.object(browser, "quit"),
                      patch.object(flow, "cleanup_profile"),
                      patch.object(flow, "apply_with_driver", side_effect=mock_application),
                      patch.object(flow, "worker_boundary", side_effect=lambda event: {"allow": event == "lookup_start"}),
                      patch.object(browser, "get_log", side_effect=filtered_log if mode == "xhr" else get_log)):
                    if expected in ("site_unavailable", "portal_restricted"):
                        with self.assertRaises(flow.PortalFailure) as error:
                            flow.execute_flow(*payload)
                        self.assertEqual(error.exception.kind, expected)
                        if reason:
                            self.assertIn(reason, str(error.exception))
                        if mode in ("429", "portal-429"):
                            self.assertEqual(error.exception.retry_after, "120")
                    else:
                        result = flow.execute_flow(*payload)
                        self.assertEqual(result.get("lookup_result", result["result"]), expected)
                        self.assertEqual(result["result"], "APPLIED" if submissions else expected)
                    self.assertEqual(server.submissions - before, submissions)
                    if mode.startswith("portal-"):
                        self.assertEqual(server.portal_searches - searches_before, 1)
                print(f"{mode}: {expected}, application_submissions={submissions}", flush=True)

            try:
                with patch.dict(os.environ, {"NEXT_PUBLIC_APP_ENV": "local", "NATIONAL_SUPPORT_HEADLESS": "true",
                                             "NATIONAL_SUPPORT_MOCK_ORIGIN": origin}):
                    with flow.create_driver() as browser:
                        cases = [
                            ("portal-year", "SUPPORT"), ("portal-transient", "SUPPORT"),
                            ("portal-non-support", "NON_SUPPORT"), ("portal-standby", "STANDBY"),
                            ("portal-empty", "NO_RESULT", 1),
                            ("portal-other-period", "site_unavailable", 0, "요청 연도·주기"),
                            ("portal-wrong-year", "site_unavailable", 0, "완료됐음을"),
                            ("portal-unrelated", "site_unavailable", 0, "완료됐음을"),
                            ("portal-failed-envelope", "site_unavailable", 0, "완료됐음을"),
                            ("portal-mismatch", "site_unavailable", 0, "일치하지 않습니다"),
                            ("portal-partial", "site_unavailable", 0, "일치하지 않습니다"),
                            ("table", "SUPPORT"), ("non-support", "NON_SUPPORT"), ("standby", "STANDBY"),
                            ("empty", "NO_RESULT", 1), ("delay", "NO_RESULT", 1), ("xhr", "NO_RESULT", 1),
                            ("navigation", "SUPPORT"), ("navigation-empty", "NO_RESULT", 1),
                            ("transient-support", "SUPPORT"), ("transient-non-support", "NON_SUPPORT"),
                            ("transient-standby", "STANDBY"), ("render-lag", "SUPPORT"),
                            ("other-period", "site_unavailable", 0, "요청 연도·주기"),
                            ("malformed", "site_unavailable", 0, "해석"),
                            ("conflict", "site_unavailable", 0, "충돌"),
                            ("missing-result", "site_unavailable", 0, "일치하지 않습니다"),
                            ("mismatched-screen", "site_unavailable", 0, "일치하지 않습니다"),
                            ("stale-table", "site_unavailable", 0, "일치하지 않습니다"),
                            ("stale-empty", "site_unavailable", 0, "일치하지 않습니다"),
                            ("no-completion", "site_unavailable", 0, "완료됐음을"),
                            ("unrelated", "site_unavailable", 0, "완료됐음을"),
                            ("wrong-input", "site_unavailable", 0, "완료됐음을"),
                            ("accepted", "site_unavailable", 0, "완료됐음을"),
                            ("busy-response", "site_unavailable", 0, "완료됐음을"),
                            ("partial-http", "site_unavailable", 0, "완료됐음을"),
                            ("blank", "site_unavailable", 0, "완료됐음을"),
                        ]
                        for case in cases:
                            with self.subTest(mode=case[0]):
                                run_case(browser, *case)
                    flow.cleanup_profile()
                    for code in ("403", "429", "portal-429"):
                        with self.subTest(mode=code):
                            with flow.create_driver() as browser:
                                run_case(browser, code, "portal_restricted", 0, "HTTP " + code.removeprefix("portal-"))
                            flow.cleanup_profile()
            finally:
                flow.cleanup_profile()
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main(verbosity=2)
