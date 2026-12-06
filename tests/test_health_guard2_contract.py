import json
import unittest
from unittest.mock import Mock, patch

from 건강디딤돌_접수_자동화 import classify_journal_guard_result
from scratch import national_support_flow_cli as portal


class HealthGuard2ContractTests(unittest.TestCase):
    def test_only_explicit_policy_reasons_are_skips(self):
        for reason in ("JOURNAL_REGISTERED", "TARGET_STATUS", "INFO_CHANGED"):
            with self.subTest(reason=reason):
                self.assertEqual(
                    classify_journal_guard_result({"allow": False, "reason": reason}),
                    reason,
                )

    def test_explicit_allow_is_the_only_success(self):
        self.assertEqual(classify_journal_guard_result({"allow": True}), "ALLOW")

    def test_invalid_or_error_responses_fail_closed(self):
        for response in (
            None,
            False,
            {},
            {"allow": None},
            {"allow": False},
            {"allow": False, "reason": "GUARD_ERROR"},
            {"allow": None, "reason": "JOURNAL_REGISTERED"},
            True,
        ):
            with self.subTest(response=response):
                self.assertEqual(classify_journal_guard_result(response), "GUARD_ERROR")

    def test_mixed_allow_reason_responses_fail_closed(self):
        for response in (
            {"allow": True, "reason": "GUARD_ERROR"},
            {"allow": True, "reason": "JOURNAL_REGISTERED"},
            {"allow": False, "reason": "JOURNAL_REGISTERED", "error": "DB_FAILURE"},
        ):
            with self.subTest(response=response):
                self.assertEqual(classify_journal_guard_result(response), "GUARD_ERROR")

    def test_allow_must_be_a_real_boolean(self):
        for response in (
            {"allow": 1},
            {"allow": 0, "reason": "JOURNAL_REGISTERED"},
            {"allow": "true"},
        ):
            with self.subTest(response=response):
                self.assertEqual(classify_journal_guard_result(response), "GUARD_ERROR")


class HealthPortalAccessContractTests(unittest.TestCase):
    def test_health_result_requires_the_exact_year_and_period(self):
        self.assertEqual(portal.classify_lookup_candidates([(True, False, "SUPPORT")]), "NO_RESULT")
        self.assertEqual(portal.classify_lookup_candidates([(False, True, "NON_SUPPORT")]), "NO_RESULT")
        self.assertEqual(portal.classify_lookup_candidates([(True, True, None)]), "STANDBY")
        self.assertEqual(portal.classify_lookup_candidates([(True, True, "NON_SUPPORT")]), "NON_SUPPORT")

    def test_restriction_survives_the_browser_log_read(self):
        class FixtureDriver:
            get_log = Mock(side_effect=[[
                {"message": json.dumps({"message": {
                    "method": "Network.responseReceived",
                    "params": {"type": "Document", "response": {
                        "url": portal.LOOKUP_URL, "status": 429, "headers": {"Retry-After": "180"},
                    }},
                }})},
            ]])

        driver = FixtureDriver()
        for _ in range(2):
            with self.assertRaises(portal.PortalFailure) as caught:
                portal.check_portal_access(driver)
            self.assertEqual(caught.exception.kind, "portal_restricted")
            self.assertEqual(caught.exception.retry_after, "180")
        driver.get_log.assert_called_once_with("performance")

    @patch.dict("os.environ", {"NEXT_PUBLIC_APP_ENV": "local", "NATIONAL_SUPPORT_MOCK_ORIGIN": "https://example.invalid"})
    def test_local_mode_rejects_a_non_loopback_mock_before_driver_creation(self):
        with patch.object(portal, "create_driver") as create:
            with self.assertRaises(portal.PortalFailure):
                portal.execute_flow("0", "0", "", "", "", "2026", "하반기")
        create.assert_not_called()


if __name__ == "__main__":
    unittest.main()
