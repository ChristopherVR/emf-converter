"""Find malware lures in GitHub text without visiting links or executing anything.

Every match is reported. With MALWARE_ACTION=remove, a near-certain match from
someone without a role in the repository is also removed.
"""
import html
import http.client
import json
import os
import re
import sys
import unicodedata
from pathlib import Path
from urllib.parse import quote, urlencode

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

# Keep transfer and execution signals on the same bounded line. Never run text.
PS_FETCH = re.compile(r"\b(?:irm|iwr|invoke-restmethod|invoke-webrequest)\b|\b(?:downloadstring|downloadfile)\s*\(", re.I)
PS_EVAL = re.compile(r"\b(?:iex|invoke-expression)\b|\bscriptblock\s*\]\s*::\s*create", re.I)
NETWORK_URI = re.compile(r"https?://[^\s<>()]+", re.I)
ENCODED_SHELL = re.compile(r"\b(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^\r\n]{0,240}(?:^|[ \t])-(?:enc|encodedcommand)(?=[\s:=]|$)", re.I)
NATIVE_TRANSFER = re.compile(r"\b(?:certutil(?:\.exe)?[^\r\n]{0,160}-urlcache\b|bitsadmin(?:\.exe)?[^\r\n]{0,160}/transfer\b|mshta(?:\.exe)?[ \t]+https?://)", re.I)

# ---- Commands that fetch code and run it, with or without a visible address ----
FETCH = (r"(?:\b(?:irm|iwr|curl|wget|invoke-restmethod|invoke-webrequest|start-bitstransfer)(?:\.exe)?\b"
         r"|\b(?:downloadstring|downloaddata|downloadfile|openread|getstringasync)\b)")
EVAL = r"(?:\b(?:iex|invoke-expression)\b|\bscriptblock\s*\]\s*::\s*create\b)"
NESTED = re.compile(EVAL + r"[\s(\"'$&@{]{0,12}(?:(?:\[[\w.]{1,60}\]|new-object|new\b|(?:system\.)?net\.\w{1,30})[\s().:]{0,6}){0,4}"
                    + FETCH + r"[\s(\"'$]{1,8}\S{2}", re.I)
PIPED = re.compile(FETCH + r"[\s(\"'$]{1,8}[^\s|][^|\r\n]{0,400}\|\s{0,8}(?:%\s{0,4}\{\s{0,4}|foreach-object\s{0,4}\{\s{0,4})?[&.]?\s{0,4}" + EVAL, re.I)
STORED = re.compile(r"\$(\w{1,40})\s{0,8}=[^\r\n;]{0,200}?" + FETCH, re.I)
EVAL_VARIABLE = re.compile(EVAL + r"[\s(\"'&]{0,8}\$(\w{1,40})|\$(\w{1,40})\s{0,8}\|\s{0,8}" + EVAL, re.I)
SHELL = r"(?:sudo\s+(?:-\w+\s+){0,3})?(?:/[\w/]{1,30}/)?(?:env\s+)?(?:(?:ba|z|da|k|fi)?sh\b|osascript\b|(?:python[\d.]{0,4}|perl|ruby|node)\b(?!\s+-m\b))"
UNIX_REMOTE = re.compile(
    r"\b(?:curl|wget)\b[^\r\n|]{1,400}\|\s{0,8}" + SHELL
    + r"|\b(?:(?:ba|z|da|k)?sh|eval|source)\s{1,8}(?:-\w{1,6}\s{1,8})?[\"']?(?:<\(|\$\(|`)\s{0,8}(?:curl|wget)\b", re.I)
UNIX_DECODED = re.compile(r"\b(?:base64\s{1,8}(?:-d|--decode)|xxd\s{1,8}-r\S{0,4}(?:\s{1,4}-p)?|rev)\b[^\r\n|]{0,100}\|\s{0,8}" + SHELL, re.I)
SCRIPT_REMOTE = re.compile(r"\b(?:exec|eval)\s{0,4}\(\s{0,4}(?:requests\.get|urllib|__import__|(?:\(?await\s{0,4}\(?){1,3}fetch)\b", re.I)
ENCODED_PAYLOAD = re.compile(r"\b(?:powershell|pwsh)(?:\.exe)?\b[^\r\n]{0,240}\s[-/](?:e|ec|en|enc\w{0,12})[\s:]{1,4}[\"']?[A-Za-z0-9+/=]{24}", re.I)
NATIVE_REMOTE = re.compile(
    r"\bmshta(?:\.exe)?\s{1,8}[\"']?(?:https?:|javascript:|vbscript:|[\w-]{1,63}(?:\.[\w-]{1,63}){1,5}/)"
    r"|\bregsvr32(?:\.exe)?\b[^\r\n]{0,120}/i:[\"']?https?:"
    r"|\brundll32(?:\.exe)?\b[^\r\n]{0,120}(?:javascript:|https?:|\\\\[\w.-]{1,120}@)"
    r"|\\\\[\w.-]{1,120}@(?:ssl|\d{2,5})(?:@\d{2,5})?\\", re.I)
NATIVE_INSTALL = re.compile(r"\bmsiexec(?:\.exe)?\b[^\r\n]{0,120}\bhttps?:", re.I)

# ---- Ways to hide what a command does ----
FORMATTED = re.compile(r"([\"'])([^\"'\r\n]{1,300})\1\s{0,8}-f\s{0,8}((?:[\"'][^\"'\r\n]{0,100}[\"']\s{0,4}(?:,\s{0,4})?){1,20})", re.I)
QUOTED = re.compile(r"[\"']([^\"'\r\n]{0,100})[\"']")
JOINED = re.compile(r"(?<=[\w:/.-])([\"'])\s{0,4}\+\s{0,4}\1(?=[\w:/.-])")
SPLIT_WORD = re.compile(r"(?<=[A-Za-z])[`^](?=[A-Za-z])")
HIDDEN_TEXT = re.compile(
    r"\[char(?:\[\])?\]\s{0,4}\(?\s{0,4}(?:0x)?\d|\bfrombase64string\b|\[array\]\s{0,4}::\s{0,4}reverse|\[-1\s{0,4}\.\.\s{0,4}-"
    r"|-bxor\b|\$(?:pshome|env:comspec|shellid)\s{0,4}\[|\bg(?:cm|al)\s{1,4}[\"']?i\S{0,4}\*|(?<=[\"')])\s{0,4}-(?:join|replace)\b", re.I)
# A hidden command name: &("i"+"ex"), .($pshome[4]+...), & (gcm i*x)
HIDDEN_CALL = re.compile(r"(?:^|[|;({\s])[&.]\s{0,4}\(\s{0,4}(?:\$(?:pshome|env:|shellid|verbosepreference)|g(?:cm|al)\s|get-(?:command|alias)\s)", re.I | re.M)

# ---- Instructions that talk someone into running it ----
OPEN_SHELL = re.compile(
    r"\bwin(?:dows)?(?:\s{0,2}key)?\s{0,3}\+\s{0,3}[rx]\b"
    r"|\b(?:open|launch|start|run|use)\b[^\r\n.]{0,40}\b(?:powershell|terminal|cmd|command prompt|run (?:dialog|box))\b", re.I)
PASTE = re.compile(r"\bpast(?:e|ing)\b|\bctrl\s{0,3}\+\s{0,3}v\b|\bcopy\b[^\r\n.]{0,30}\b(?:run|execute|enter)\b", re.I)
FENCE = re.compile(r"[ >]{0,6}(?:```|~~~)")
STOCK_PASSWORD = re.compile(r"\bpass(?:word|code)?\s{0,4}[:=]\s{0,4}[`*\"']{0,3}(\S{3,40})", re.I)

# Published installers. A command that only fetches from these is reported, never removed.
# Shared hosts are listed with the owner's path, since anyone can publish there.
KNOWN_INSTALLERS = (
    "astral.sh/", "bun.sh/", "bun.com/", "claude.ai/", "community.chocolatey.org/", "deno.land/",
    "fnm.vercel.app/", "get.docker.com/", "get.pnpm.io/", "get.scoop.sh/", "install.python-poetry.org/",
    "mise.run/", "sh.rustup.rs/", "static.rust-lang.org/", "win.rustup.rs/", "volta.sh/",
    "github.com/christophervr/", "raw.githubusercontent.com/christophervr/", "christophervr.github.io/",
    "raw.githubusercontent.com/homebrew/", "raw.githubusercontent.com/nvm-sh/",
    "raw.githubusercontent.com/scoopinstaller/",
)
TARGET = re.compile(FETCH + r"(?:[\s(]{1,8}-{1,2}[\w-]{1,30}(?:\s{1,4}\d{1,5})?(?=[\s(\"']))*[\s(\"']{0,8}(?:https://)?"
                    r"((?:[a-z0-9-]{1,63}\.){1,6}[a-z]{2,20}(?:/[^\s\"'|;)<>]{0,300})?)(?=[\s\"'|;)<>`]|$)", re.I)

def unfold(value):
    """Undo cheap disguises as plain text. Returns (text, whether a word was disguised)."""
    text = html.unescape(unicodedata.normalize("NFKC", value))
    text = text.translate({0x201C: '"', 0x201D: '"', 0x2018: "'", 0x2019: "'", 0x2013: "-", 0x2014: "-", 0x2212: "-"})
    visible = "".join(c for c in text if unicodedata.category(c) != "Cf")
    disguised = False

    def fill(match):
        nonlocal disguised
        template, words = match[2], QUOTED.findall(match[3])
        if re.search(r"\w\{\d{1,2}\}|\{\d{1,2}\}\w|\}\{", template):
            disguised = True
        filled = re.sub(r"\{(\d{1,2})\}", lambda m: words[int(m[1])] if int(m[1]) < len(words) else m[0], template)
        return match[1] + filled + match[1]
    text = JOINED.sub("", FORMATTED.sub(fill, visible))
    # Markdown puts backticks around words, never between two letters of one word.
    text = SPLIT_WORD.sub("", text)
    commands = re.compile(FETCH + "|" + EVAL + r"|https?://|\b(?:powershell|mshta|certutil)\b", re.I)
    if len(commands.findall(text)) > len(commands.findall(visible)):
        disguised = True
    return text[:4 * MAX_TEXT], disguised

def code_blocks(lines):
    """Fenced code, one string per block. A command there can span several lines."""
    blocks, current = [], None
    for line in lines:
        if FENCE.match(line):
            if current:
                blocks.append("\n".join(current))
            current = [] if current is None else None
        elif current is not None:
            current.append(line)
    if current:
        blocks.append("\n".join(current))
    return [block[:8000] for block in blocks]

def known_installer(unit):
    """Whether everything this command fetches comes from a published installer."""
    fetches = len(re.findall(FETCH, unit, re.I))
    targets = [t.lower() + ("" if "/" in t else "/") for t in TARGET.findall(unit)]
    return bool(targets) and len(targets) == fetches and all(
        ".." not in t and "%" not in t and t.startswith(KNOWN_INSTALLERS) for t in targets)

def runs_remote_code(unit):
    if NESTED.search(unit) or PIPED.search(unit):
        return True
    stored = {name.lower() for name in STORED.findall(unit)}
    return bool(stored) and any((a or b).lower() in stored for a, b in EVAL_VARIABLE.findall(unit))

def analyse(value):
    """Rule ids that match, and the subset certain enough to act on."""
    if not isinstance(value, str):
        return set(), set()
    raw = value[:MAX_TEXT]
    value, disguised = unfold(raw)
    flags, certain = set(), set()
    if COMMAND_PIPE.search(value):
        flags.add("M01")
    lines = value.splitlines()
    # The field cap above also bounds the work on a single long line.
    for line in lines:
        if NETWORK_URI.search(line) and PS_FETCH.search(line) and PS_EVAL.search(line):
            flags.add("M04")
        if ENCODED_SHELL.search(line) or (NETWORK_URI.search(line) and NATIVE_TRANSFER.search(line)):
            flags.add("M05")

    # A command can span several lines of a code block, so check those whole as well.
    lure = bool(OPEN_SHELL.search(value) and PASTE.search(value))
    fetched = False
    for unit in [*lines, *code_blocks(lines)]:
        known = known_installer(unit)
        found = set()
        if runs_remote_code(unit):
            found.add("M06")
            if not known:
                certain.add("M06")
        evaluates = re.search(EVAL, unit, re.I) or HIDDEN_CALL.search(unit)
        fetches = re.search(FETCH, unit, re.I)
        if (disguised or HIDDEN_TEXT.search(unit)) and (evaluates or fetches):
            found.add("M07")
            if evaluates and (HIDDEN_TEXT.search(unit) or fetches):
                certain.add("M07")
        if HIDDEN_CALL.search(unit):
            found.add("M07")
        if ENCODED_PAYLOAD.search(unit) or NATIVE_REMOTE.search(unit):
            found.add("M05")
            certain.add("M05")
        if NATIVE_INSTALL.search(unit):
            found.add("M05")
        if UNIX_REMOTE.search(unit) or SCRIPT_REMOTE.search(unit):
            found.add("M09")
        if UNIX_DECODED.search(unit):
            found.add("M09")
            certain.add("M09")
        flags |= found
        fetched |= bool(found) and not known
    if lure and flags & {"M01", "M04", "M05", "M06", "M07", "M09"}:
        flags.add("M08")
        if fetched:
            certain.add("M08")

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
        # The "fix.zip, password: changeme" campaign that targets issue trackers.
        given = STOCK_PASSWORD.search(vicinity)
        if given and (ARCHIVE.search(vicinity) or DOWNLOAD.search(vicinity)):
            flags.add("M02")
            if given[1].strip("`*\"'.,").lower() == "changeme":
                certain.add("M02")
    return flags, certain

def scan(value):
    return analyse(value)[0]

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

def render(link, ids, truncated, removed=False):
    status = "Review recommended" if ids else "No matching indicators"
    if truncated:
        status += " (scan truncated)"
    lines = ["## GitHub content malware indicators", "", f"**{status}**.",
             f"[Open the GitHub item]({link})"]
    if ids:
        lines.append("Rule IDs: " + ", ".join(ids) + ".")
        lines.append("Inspect in GitHub without opening unknown links."
                     + ("" if removed else " No content was changed."))
    if truncated:
        lines.append("Only the first 65,536 characters of each field were scanned.")
    return "\n".join(lines) + "\n"

INSIDERS = {"OWNER", "MEMBER", "COLLABORATOR"}
LOGIN = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})")
NOTICE = ("A {what} was removed automatically because it told readers to run a command that "
          "downloads and runs unknown code. **If you ran it, disconnect that computer, run a full "
          "antivirus scan, and change your passwords from another device.**\n\n"
          "Never paste commands from strangers into a terminal. If this was a mistake, "
          "a maintainer can help.")

def removable(item, *fields):
    """Near-certain malware from someone without a role here. Others are only reported."""
    user = item.get("user")
    if not isinstance(user, dict) or user.get("type") != "User":
        return False
    if item.get("author_association") in INSIDERS or item.get("author_association") is None:
        return False
    return any(analyse(field)[1] for field in fields)

def api_write(method, path, token, body=None, ok=(200, 201, 204)):
    """Send one change to a fixed TLS origin. Callers build paths from validated ids only."""
    conn = http.client.HTTPSConnection(API_HOST, timeout=15)
    try:
        conn.request(method, path, body=None if body is None else json.dumps(body), headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2026-03-10",
            "User-Agent": "github-content-malware-indicators",
        })
        response = conn.getresponse()
        response.read(MAX_API_PAGE)
        if response.status not in ok:
            raise ValueError("unexpected API status")
    finally:
        conn.close()

def remove(event_name, payload, repo, token, write=api_write):
    """Remove the item when it is removable. Returns whether it was."""
    validate_repo(repo)
    issue = payload.get("issue")
    if event_name == "issue_comment":
        item = payload["comment"]
        if not removable(item, item.get("body")):
            return False
        # 404: someone else already deleted it.
        write("DELETE", f"/repos/{repo}/issues/comments/{positive_id(item['id'])}", token, ok=(204, 404))
        write("POST", f"/repos/{repo}/issues/{positive_id(issue['number'])}/comments", token,
              {"body": NOTICE.format(what="comment")}, ok=(201, 403, 410))
        return True
    if event_name == "issues" and removable(issue, issue.get("title"), issue.get("body")):
        # Issues cannot be deleted with this token. GitHub keeps the old text in the
        # edit history, so a mistake can be undone.
        path = f"/repos/{repo}/issues/{positive_id(issue['number'])}"
        write("PATCH", path, token, {"title": "[Removed: possible malware]", "state": "closed",
                                     "state_reason": "not_planned",
                                     "body": NOTICE.format(what="post")})
        write("PUT", path + "/lock", token, {"lock_reason": "spam"})
        return True
    return False

def report_link(item):
    """GitHub has no API for abuse reports, so link to its form with the account filled in."""
    login = (item.get("user") or {}).get("login")
    if not isinstance(login, str) or not LOGIN.fullmatch(login):
        return "https://github.com/contact/report-abuse"
    return "https://github.com/contact/report-abuse?category=report-abuse&report=" + quote(login + " (user)")

def render_removal(item):
    return ("\n**Removed automatically.** GitHub only accepts abuse reports from a person: "
            f"[report the account]({report_link(item)}).\n")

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

def review_window(repo, token, fetch=review_page, write=None):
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
                removed = write is not None and removable(item, body)
                if removed:
                    write("DELETE", f"/repos/{repo}/pulls/comments/{cid}", token, ok=(204, 404))
                reports.append((link, ids, report_link(item) if removed else ""))
        if len(batch) < REVIEW_PAGE_SIZE:
            break
    return reports, len(seen), skipped, truncated

def render_review_window(reports, scanned, skipped, truncated):
    status = "Review recommended" if reports else "No matching indicators"
    if skipped or truncated:
        if not reports:
            status += " in scanned text"
        status += " (scan incomplete)"
    lines = ["## Recent inline review malware indicators", "", f"**{status}**.",
             f"Scanned {scanned} inline review comments; "
             f"skipped {skipped} with invalid metadata; truncated {truncated}."]
    for link, ids, abuse_form in reports:
        lines.append(f"- [Open inline comment]({link}): " + ", ".join(ids)
                     + (f". Removed; [report the account]({abuse_form})" if abuse_form else ""))
    changed = sum(bool(report[2]) for report in reports)
    lines.append(f"Recent window only. Removed {changed}." if changed
                 else "Recent window only. No content was changed.")
    return "\n".join(lines) + "\n"

def main():
    try:
        repo = os.environ["GITHUB_REPOSITORY"]
        acting = os.environ.get("MALWARE_ACTION") == "remove"
        if sys.argv[1:] == ["--recent-inline-reviews"]:
            report = render_review_window(*review_window(
                repo, os.environ["GITHUB_TOKEN"], write=api_write if acting else None))
        elif not sys.argv[1:]:
            with open(os.environ["GITHUB_EVENT_PATH"], "rb") as event_file:
                raw = event_file.read(MAX_EVENT + 1)
            if len(raw) > MAX_EVENT:
                raise ValueError("payload too large")
            event_name, payload = os.environ["GITHUB_EVENT_NAME"], json.loads(raw)
            found = inspect(event_name, payload, repo)
            removed = acting and remove(event_name, payload, repo, os.environ["GITHUB_TOKEN"])
            report = render(*found, removed=removed)
            if removed:
                report += render_removal(payload.get("comment") or payload["issue"])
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
