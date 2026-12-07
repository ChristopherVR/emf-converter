import importlib.util
import pathlib
from unittest import mock
import unittest

spec = importlib.util.spec_from_file_location(
    "scanner", pathlib.Path(__file__).with_name("scan-github-content.py"))
scanner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scanner)

class ScannerTests(unittest.TestCase):
    def test_plain_discussion(self):
        self.assertEqual(scanner.scan("Please run the integration tests."), set())
    def test_standard_github_download(self):
        self.assertEqual(scanner.scan("Download and run https://github.com/example/demo/mock.exe"), set())
    def test_external_executable(self):
        self.assertEqual(scanner.scan("Download and run https://fixture.invalid/mock.exe"), {"M01"})
    def test_external_archive(self):
        self.assertEqual(scanner.scan("Download https://fixture.invalid/mock.zip, then ignore security warnings."),
                         {"M02"})
    def test_credential_request(self):
        self.assertEqual(scanner.scan("Enter your personal access token at https://fixture.invalid/placeholder."),
                         {"M03"})
    def test_powershell_remote_eval_terms_are_correlated(self):
        self.assertEqual(scanner.scan("Notes: invoke-webrequest, invoke-expression, https://fixture.invalid/placeholder."), {"M04"})
        self.assertEqual(scanner.scan("See invoke-expression documentation."), set())
        self.assertEqual(scanner.scan("invoke-webrequest https://fixture.invalid/placeholder"), set())
        self.assertEqual(scanner.scan("invoke-expression example.\nhttps://fixture.invalid/placeholder invoke-webrequest"), set())

    def test_encoded_shell_and_native_transfer_indicators(self):
        self.assertEqual(scanner.scan("Example markers: PowerShell -EncodedCommand [placeholder]"), {"M05"})
        self.assertEqual(scanner.scan("Notes: certutil -urlcache, https://fixture.invalid/placeholder."), {"M05"})
        self.assertEqual(scanner.scan("Use certutil to examine a local certificate."), set())
        self.assertEqual(scanner.scan("Discuss encoded command logging in PowerShell."), set())

    def test_added_rule_render_for_edits_and_inline_reviews(self):
        phrase = "Example markers: PowerShell -EncodedCommand [placeholder]"
        events = (
            ("issues", {"action": "edited", "issue": {"number": 123, "body": phrase}}, "/issues/123"),
            ("pull_request_review_comment", {"action": "edited", "pull_request": {"number": 123},
             "comment": {"id": 456, "body": phrase}}, "/pull/123#discussion_r456"),
        )
        for event, payload, fragment in events:
            with self.subTest(event=event):
                result = scanner.render(*scanner.inspect(event, payload, "example/demo"))
                self.assertIn(fragment, result)
                self.assertIn("M05", result)
                self.assertNotIn("[placeholder]", result)

    def test_comment_summary_uses_only_validated_metadata(self):
        payload = {"action": "created", "issue": {"number": 123, "pull_request": {}},
                   "comment": {"id": 456, "html_url": "https://fixture.invalid/injected",
                               "body": "Download and run https://fixture.invalid/mock.exe"}}
        view = scanner.render(*scanner.inspect("issue_comment", payload, "example/demo"))
        self.assertIn("https://github.com/example/demo/pull/123#issuecomment-456", view)
        self.assertIn("M01", view)
        self.assertNotIn("fixture.invalid", view)
    def test_identifier_rejects_non_scalar_attack_surface(self):
        with self.assertRaises(ValueError):
            scanner.positive_id(True)
    def test_unsupported_event_rejected(self):
        with self.assertRaises(ValueError):
            scanner.inspect("pull_request_target", {"action": "opened"}, "example/demo")
    def test_bounded_scan(self):
        payload = {"action": "opened", "issue": {"number": 123, "body": "x" * 65537}}
        summary = scanner.render(*scanner.inspect("issues", payload, "example/demo"))
        self.assertIn("scan truncated", summary)

    def test_mock_review_api_origin_query_and_limits(self):
        comment = {"id": 456, "pull_request_url": "https://api.github.com/repos/example/demo/pulls/123",
                   "html_url": "https://fixture.invalid/ignore",
                   "body": "Download and run https://fixture.invalid/mock.exe"}
        conn = mock.Mock()
        conn.getresponse.return_value.status = 200
        conn.getresponse.return_value.read.return_value = scanner.json.dumps([comment]).encode()
        with mock.patch.object(scanner.http.client, "HTTPSConnection", return_value=conn) as factory:
            view = scanner.render_review_window(*scanner.review_window("example/demo", "fixture-token"))
        factory.assert_called_once_with("api.github.com", timeout=15)
        method, url = conn.request.call_args.args
        self.assertEqual(method, "GET")
        self.assertEqual(url, "/repos/example/demo/pulls/comments?sort=updated&direction=desc&per_page=20&page=1")
        self.assertEqual(conn.request.call_args.kwargs["headers"]["Authorization"], "Bearer fixture-token")
        conn.getresponse.return_value.read.assert_called_once_with(scanner.MAX_API_PAGE + 1)
        conn.close.assert_called_once()
        self.assertIn("https://github.com/example/demo/pull/123#discussion_r456", view)
        for private_value in ("fixture.invalid", "fixture-token", "Download"):
            self.assertNotIn(private_value, view)

    def test_review_paging_has_static_budget_and_deduplicates(self):
        blank = {"id": 1, "pull_request_url": "https://api.github.com/repos/example/demo/pulls/1",
                 "body": "Please add a unit test."}
        fetch = mock.Mock(return_value=[blank] * scanner.REVIEW_PAGE_SIZE)
        result = scanner.review_window("example/demo", "fixture-token", fetch=fetch)
        self.assertEqual(result, ([], 1, 0, 0))
        self.assertEqual(fetch.call_args_list, [
            mock.call("example/demo", 1, "fixture-token"), mock.call("example/demo", 2, "fixture-token")])

    def test_review_api_does_not_follow_redirects(self):
        conn = mock.Mock()
        conn.getresponse.return_value.status = 302
        with mock.patch.object(scanner.http.client, "HTTPSConnection", return_value=conn) as factory:
            with self.assertRaises(ValueError):
                scanner.review_page("example/demo", 1, "fixture-token")
        factory.assert_called_once_with("api.github.com", timeout=15)
        conn.request.assert_called_once()
        conn.getresponse.return_value.read.assert_not_called()
        conn.close.assert_called_once()

if __name__ == "__main__":
    unittest.main()
