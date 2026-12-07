"""Use real Selenium with only synthetic loopback responses."""
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
from threading import Thread
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scratch"))
import national_support_flow_cli as flow


SUPPORT = '<table id="applicateGrid"><tr><td>2026</td><td>하반기</td><td>대상</td></tr></table>'
NONE = "<p>조회된 내역이 없습니다.</p>"
UNPARSEABLE = '<table id="applicateGrid"><tr><td>알 수 없음</td><td>대상</td></tr></table>'
FETCH = "fetch('/result').then(r=>r.text()).then(html=>document.querySelector('#result').innerHTML=html)"


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        mode = self.server.mode
        status = 200
        if self.path == "/result":
            if mode in ("403", "429"):
                status = int(mode)
                body = "restricted"
            else:
                body = {
                    "table": SUPPORT, "non-support": SUPPORT.replace(">대상<", ">비대상<"),
                    "standby": SUPPORT.replace(">대상<", ">심사중<"),
                    "other-period": SUPPORT.replace(">하반기<", ">상반기<"),
                    "empty": NONE, "navigation": "<main id='contents'>" + SUPPORT + "</main>",
                    "delay": NONE, "stale-table": SUPPORT, "stale-empty": NONE, "blank": "",
                    "malformed": UNPARSEABLE,
                }[mode]
                if mode == "delay":
                    time.sleep(1.2)
        else:
            initial = {"stale-table": SUPPORT, "stale-empty": NONE}.get(mode, "")
            action = "location.href='/result'" if mode == "navigation" else FETCH
            if mode == "no-network-completion":
                action = "setTimeout(()=>document.querySelector('#result').textContent='조회된 내역이 없습니다.', 600)"
            body = (
                '<main id="contents"><article><div class="listSearch"><div><figure><div><input></div></figure>'
                '<figure></figure><figure><div><input></div></figure><figure><div><input type="text"></div></figure></div>'
                f'<button onclick="{action}">조회</button></div><div id="result">{initial}</div></article></main>'
            )
        self.send_response(status)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        if status == 429:
            self.send_header("Retry-After", "120")
        self.end_headers()
        self.wfile.write(("<!doctype html>" + body).encode("utf-8"))

    def log_message(self, *_):
        pass


class PortalFixtures(unittest.TestCase):
    def test_lookup_presentations(self):
        with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            os.environ["NEXT_PUBLIC_APP_ENV"] = "local"
            os.environ["NATIONAL_SUPPORT_HEADLESS"] = "true"
            os.environ["NATIONAL_SUPPORT_MOCK_ORIGIN"] = f"http://127.0.0.1:{server.server_port}"
            flow.configure_portal_urls()
            flow.worker_boundary = lambda event: {"allow": event == "lookup_start"}
            def lookup(driver):
                return flow.lookup_with_driver(driver, "10000000001", "00000000000", "합성대표", 2026, "하반기")

            try:
                with flow.create_driver() as browser:
                    driver = flow.EventFiringWebDriver(browser, flow.PortalInteractionGuard())
                    for mode, expected in [
                        ("table", "SUPPORT"), ("non-support", "NON_SUPPORT"), ("standby", "STANDBY"),
                        ("other-period", "NO_RESULT"), ("empty", "NO_RESULT"), ("navigation", "SUPPORT"),
                        ("delay", "NO_RESULT"), ("no-network-completion", "NO_RESULT"),
                        ("stale-table", "site_unavailable"), ("stale-empty", "site_unavailable"),
                        ("blank", "site_unavailable"), ("malformed", "site_unavailable"),
                    ]:
                        with self.subTest(mode=mode):
                            server.mode = mode
                            if expected == "site_unavailable":
                                with self.assertRaises(flow.PortalFailure) as error:
                                    lookup(driver)
                                self.assertEqual(error.exception.kind, expected)
                            else:
                                self.assertEqual(lookup(driver), expected)
                flow.cleanup_profile()

                for mode in ("403", "429"):
                    with self.subTest(mode=mode):
                        server.mode = mode
                        with flow.create_driver() as browser:
                            driver = flow.EventFiringWebDriver(browser, flow.PortalInteractionGuard())
                            with self.assertRaises(flow.PortalFailure) as error:
                                lookup(driver)
                            self.assertEqual(error.exception.kind, "portal_restricted")
                            self.assertIn("HTTP " + mode, str(error.exception))
                            if mode == "429":
                                self.assertEqual(error.exception.retry_after, "120")
                        flow.cleanup_profile()
            finally:
                flow.cleanup_profile()
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main(verbosity=2)
