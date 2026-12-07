"""Report possible social-engineering content without visiting links or executing text."""
import http.client
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlencode

MAX_EVENT = 1024 * 1024
MAX_TEXT = 65536
REVIEW_PAGE_SIZE = 20
REVIEW_PAGES = 2
MAX_API_PAGE = 8 * 1024 * 1024
API_HOST = "api.github.com"
REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]{1,100}")
EXTERNAL = re.compile(r"https?://(?!github\.com(?=[/:?#\s]|$)|docs\.github\.com(?=[/:?#\s]|$))[^\s<>()]+", re.I)
DOWNLOAD = re.compile(r"\b(?:download|retrieve|grab)\b", re.I)
EXECUTE = re.compile(r"\b(?:run|execute|launch|double[- ]click)\b", re.I)
EXECUTABLE = re.compile(r"\.(?:exe|msi|bat|cmd|ps1|scr|vbs|hta|apk)\b", re.I)
ARCHIVE = re.compile(r"\.(?:zip|7z|rar)\b|\barchive\b", re.I)
BYPASS = re.compile(r"\b(?:disable|turn off|bypass|ignore)\b[^\n]{0,65}\b(?:antivirus|defender|smartscreen|security warnings?)\b", re.I)
PASSWORD_ARCHIVE = re.compile(r"\b(?:password[- ]protected|archive password|zip password)\b", re.I)
SECRET = re.compile(r"\b(?:personal access token|recovery code|one[- ]time code|verification code|password|seed phrase)\b", re.I)
SUBMIT = re.compile(r"\b(?:enter|paste|submit|provide|upload|send)\b", re.I)
COMMAND_PIPE = re.compile(r"\b(?:curl|wget)\b[^\n|]{0,400}\|\s*(?:sudo\s+)?(?:bash|sh|zsh)\b", re.I)

# Keep transfer and execution signals on the same bounded line. Never decode or run text.
PS_FETCH = re.compile(r"\b(?:irm|iwr|invoke-restmethod|invoke-webrequest)\b|\b(?:downloadstring|downloadfile)\s*\(", re.I)
PS_EVAL = re.compile(r"\b(?:iex|invoke-expression)\b|\bscriptblock\s*\]\s*::\s*create", re.I)
NETWORK_URI = re.compile(r"https?://[^\s<>()]+", re.I)
ENCODED_SHELL = re.compile(r"\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\r\n]{0,240}(?:^|[ \t])-(?:enc|encodedcommand)(?=[\s:=]|$)", re.I)
NATIVE_TRANSFER = re.compile(r"\b(?:certutil(?:\.exe)?[^\r\n]{0,160}-urlcache\b|bitsadmin(?:\.exe)?[^\r\n]{0,160}/transfer\b|mshta(?:\.exe)?[ \t]+https?://)", re.I)

def scan(value):
    if not isinstance(value, str):
        return set()
    value = value[:MAX_TEXT]
    flags = set()
    if COMMAND_PIPE.search(value):
        flags.add("M01")
    for line in value.splitlines():
        line = line[:2048]
        if NETWORK_URI.search(line) and PS_FETCH.search(line) and PS_EVAL.search(line):
            flags.add("M04")
        if ENCODED_SHELL.search(line) or (NETWORK_URI.search(line) and NATIVE_TRANSFER.search(line)):
            flags.add("M05")
    for hit in EXTERNAL.finditer(value):
        start, end = hit.span()
        vicinity = value[max(0, start - 180):min(len(value), end + 180)]
        if DOWNLOAD.search(vicinity) and EXECUTE.search(vicinity) and EXECUTABLE.search(vicinity):
            flags.add("M01")
        if DOWNLOAD.search(vicinity) and ARCHIVE.search(vicinity) and (
            BYPASS.search(vicinity) or (PASSWORD_ARCHIVE.search(vicinity) and EXECUTE.search(vicinity))
        ):
            flags.add("M02")
        if SECRET.search(vicinity) and SUBMIT.search(vicinity):
            flags.add("M03")
    return flags

def positive_id(value):
    # Reject strings, bools and unbounded values, even from an unexpected payload.
    if type(value) is int and 0 < value < 10**20:
        return str(value)
    raise ValueError("invalid id")

def validate_repo(repo):
    if not REPO.fullmatch(repo) or repo.split("/")[1] in {".", ".."}:
        raise ValueError("invalid repository")

def inspect(event_name, payload, repo):
    validate_repo(repo)
    action = payload.get("action")
    if event_name == "issue_comment" and action in ("created", "edited"):
        issue, item = payload["issue"], payload["comment"]
        page = "pull" if isinstance(issue.get("pull_request"), dict) else "issues"
        number = positive_id(issue["number"])
        anchor = "#issuecomment-" + positive_id(item["id"])
        fields = (item.get("body"),)
    elif event_name == "pull_request_review_comment" and action in ("created", "edited"):
        item = payload["comment"]
        page, number = "pull", positive_id(payload["pull_request"]["number"])
        anchor = "#discussion_r" + positive_id(item["id"])
        fields = (item.get("body"),)
    elif event_name == "pull_request_review" and action in ("submitted", "edited"):
        item = payload["review"]
        page, number = "pull", positive_id(payload["pull_request"]["number"])
        anchor = "#pullrequestreview-" + positive_id(item["id"])
        fields = (item.get("body"),)
    elif event_name == "issues" and action in ("opened", "edited"):
        issue = payload["issue"]
        page, number, anchor = "issues", positive_id(issue["number"]), ""
        fields = (issue.get("title"), issue.get("body"))
    else:
        raise ValueError("unsupported event or action")
    ids = sorted(set().union(*(scan(field) for field in fields)))
    truncated = any(isinstance(field, str) and len(field) > MAX_TEXT for field in fields)
    return f"https://github.com/{repo}/{page}/{number}{anchor}", ids, truncated

def render(link, ids, truncated):
    status = "Review recommended" if ids else "No matching indicators"
    if truncated:
        status += " (scan truncated)"
    lines = ["## GitHub content malware indicators", "", f"**{status}**.",
             f"[Open the GitHub item]({link})"]
    if ids:
        lines.append("Rule IDs: " + ", ".join(ids) + ".")
        lines.append("Inspect in GitHub without opening unknown links. No content was changed.")
    if truncated:
        lines.append("Only the first 65,536 characters of each field were scanned.")
    return "\n".join(lines) + "\n"

def review_page(repo, page, token):
    validate_repo(repo)
    if type(page) is not int or not 1 <= page <= REVIEW_PAGES:
        raise ValueError("invalid page")
    query = urlencode({"sort": "updated", "direction": "desc",
                       "per_page": REVIEW_PAGE_SIZE, "page": page})
    # Fixed TLS origin and REST route. http.client never follows redirects.
    # Never use API-provided pagination links, URLs or comment text as destinations.
    conn = http.client.HTTPSConnection(API_HOST, timeout=15)
    try:
        conn.request("GET", f"/repos/{repo}/pulls/comments?{query}", headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/vnd.github-commitcomment.raw+json",
            "X-GitHub-Api-Version": "2026-03-10",
            "User-Agent": "github-content-malware-indicators",
        })
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError("unexpected API status")
        raw = response.read(MAX_API_PAGE + 1)
        if len(raw) > MAX_API_PAGE:
            raise ValueError("API response too large")
        result = json.loads(raw)
        if not isinstance(result, list) or len(result) > REVIEW_PAGE_SIZE:
            raise ValueError("unexpected API response")
        return result
    finally:
        conn.close()

def review_window(repo, token, fetch=review_page):
    validate_repo(repo)
    prefix = f"https://api.github.com/repos/{repo}/pulls/"
    pattern = re.compile(re.escape(prefix) + r"([1-9][0-9]{0,19})", re.I)
    seen = set()
    reports = []
    skipped = truncated = 0
    for page in range(1, REVIEW_PAGES + 1):
        batch = fetch(repo, page, token)
        if not isinstance(batch, list) or len(batch) > REVIEW_PAGE_SIZE:
            raise ValueError("unexpected API response")
        for item in batch:
            try:
                cid = positive_id(item.get("id"))
                match = pattern.fullmatch(item.get("pull_request_url", ""))
                body = item.get("body")
                if match is None or not isinstance(body, str):
                    raise ValueError("invalid review comment")
            except (AttributeError, TypeError, ValueError):
                skipped += 1
                continue
            if cid in seen:
                continue
            seen.add(cid)
            truncated += len(body) > MAX_TEXT
            ids = sorted(scan(body))
            if ids:
                link = f"https://github.com/{repo}/pull/{match[1]}#discussion_r{cid}"
                reports.append((link, ids))
        if len(batch) < REVIEW_PAGE_SIZE:
            break
    return reports, len(seen), skipped, truncated

def render_review_window(reports, scanned, skipped, truncated):
    status = "Review recommended" if reports else "No matching indicators"
    lines = ["## Recent inline review malware indicators", "", f"**{status}**.",
             f"Scanned {scanned} inline review comments; "
             f"skipped {skipped} with invalid metadata; truncated {truncated}."]
    for link, ids in reports:
        lines.append(f"- [Open inline comment]({link}): " + ", ".join(ids))
    lines.append("Recent window only. No content was changed.")
    return "\n".join(lines) + "\n"

def main():
    try:
        repo = os.environ["GITHUB_REPOSITORY"]
        if sys.argv[1:] == ["--recent-inline-reviews"]:
            report = render_review_window(*review_window(repo, os.environ["GITHUB_TOKEN"]))
        elif not sys.argv[1:]:
            with open(os.environ["GITHUB_EVENT_PATH"], "rb") as event_file:
                raw = event_file.read(MAX_EVENT + 1)
            if len(raw) > MAX_EVENT:
                raise ValueError("payload too large")
            report = render(*inspect(os.environ["GITHUB_EVENT_NAME"], json.loads(raw), repo))
        else:
            raise ValueError("unsupported argument")
        with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as summary:
            summary.write(report)
    except (KeyError, ValueError, TypeError, AttributeError, OSError, RecursionError,
            http.client.HTTPException):
        # Do not include payloads, paths, headers or exception context in logs.
        print("::error::Unable to complete the GitHub content scan safely.")
        return 1
    return 0

if __name__ == "__main__":
    sys.exit(main())
