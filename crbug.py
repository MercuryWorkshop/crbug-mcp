#!/usr/bin/env python3
"""Read public Chromium issues and Gerrit changes without authentication.

Buganizer issue details include the description and Chrome VRP reward when
available. Issue search uses Tavily with a DuckDuckGo Lite fallback.
Use `crbug.py --help` for the CLI and `get_issue` for structured issue details.
"""

import argparse
import base64
import hashlib
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from contextlib import contextmanager, suppress
from datetime import date, datetime
from html import unescape
from html.parser import HTMLParser
from http.client import HTTPException
from itertools import islice
from pathlib import Path

CACHE = Path(os.environ.get("CRBUG_CACHE", "/tmp/chrome-hunt-cache"))
CHROME_USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/159.0.0.0 Safari/537.36"
)
ISSUES_URL = "https://issues.chromium.org"
GERRIT_URL = "https://chromium-review.googlesource.com"
GITILES_URL = "https://chromium.googlesource.com"
TAVILY_URL = "https://api.tavily.com/search"
DDG_URL = "https://lite.duckduckgo.com/lite/"
GERRIT_OPTIONS = [("o", option) for option in ("CURRENT_REVISION", "CURRENT_COMMIT", "CURRENT_FILES")]
REQUEST_ERRORS = (OSError, HTTPException, ValueError)

STATUS = {
    1: "NEW", 2: "ASSIGNED", 3: "ACCEPTED", 4: "FIXED", 5: "VERIFIED",
    6: "NOT_REPRODUCIBLE", 7: "INTENDED_BEHAVIOR", 8: "OBSOLETE",
    9: "INFEASIBLE", 10: "DUPLICATE",
}


def request_text(url, data=None, headers=None, timeout=30, retries=2):
    headers = {"User-Agent": CHROME_USER_AGENT, "Accept-Language": "en-US,en;q=0.9", **(headers or {})}
    request = urllib.request.Request(url, data=data, headers=headers)
    for attempt in range(retries + 1):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as exc:
            if attempt == retries or exc.code not in (429, 500, 502, 503, 504):
                raise
            exc.close()
            time.sleep(2 * (attempt + 1))
        except (OSError, HTTPException):
            if attempt == retries:
                raise
            time.sleep(attempt + 1)


def request_json(url, **kwargs):
    raw = request_text(url, **kwargs)
    # Buganizer and Gerrit prefix JSON with an XSSI guard line.
    return json.loads(raw.partition("\n")[2] if raw.startswith(")]}'") else raw)


def cache_key(prefix, text):
    return CACHE / f"{prefix}-{hashlib.sha1(text.encode()).hexdigest()}.json"


def cached(key, fetch, *, as_json=True, cache_empty=True):
    with suppress(OSError, ValueError):
        text = key.read_text(encoding="utf-8")
        value = json.loads(text) if as_json else text
        if value or cache_empty:
            return value
    value = fetch()
    if value or cache_empty:
        with suppress(OSError):
            key.parent.mkdir(parents=True, exist_ok=True)
            file = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=key.parent, delete=False)
            temporary = Path(file.name)
            try:
                with file:
                    file.write(json.dumps(value) if as_json else value)
                temporary.replace(key)
            finally:
                temporary.unlink(missing_ok=True)
    return value


def link_target(url):
    parts = urllib.parse.urlsplit(url)
    if parts.hostname in ("www.google.com", "google.com") and parts.path == "/url":
        parameter = "q"
    elif parts.hostname in ("duckduckgo.com", "lite.duckduckgo.com") and parts.path == "/l/":
        parameter = "uddg"
    else:
        return parts
    target = urllib.parse.parse_qs(parts.query).get(parameter, [""])[0]
    return urllib.parse.urlsplit(target)


def issue_id_from_parts(parts):
    if parts.scheme not in ("http", "https"):
        return None
    if parts.hostname in ("issues.chromium.org", "issuetracker.google.com"):
        match = re.fullmatch(r"(?:/action)?/issues/([0-9]+)/?", parts.path)
    elif parts.hostname in ("crbug.com", "www.crbug.com"):
        match = re.fullmatch(r"/(?:[\w-]+/)?([0-9]+)/?", parts.path)
    elif parts.hostname == "bugs.chromium.org" and parts.path.endswith("/issues/detail"):
        issue_id = urllib.parse.parse_qs(parts.query).get("id", [""])[0]
        return issue_id if re.fullmatch(r"[0-9]+", issue_id) else None
    else:
        return None
    return match[1] if match else None


def parse_issue_id(reference):
    reference = str(reference).strip()
    match = re.fullmatch(r"#?([0-9]+)", reference)
    if match:
        return match[1]
    if "://" not in reference:
        reference = "https://" + reference.removeprefix("//")
    with suppress(ValueError):
        return issue_id_from_parts(link_target(reference))


def walk_json(value):
    yield value
    if isinstance(value, (list, dict)):
        for child in value.values() if isinstance(value, dict) else value:
            yield from walk_json(child)


LINK_HOSTS = (
    "chromium-review.googlesource.com", "crrev.com", "chromium.googlesource.com",
    "github.com", "developer.chrome.com", "bugs.chromium.org",
    "issues.chromium.org", "source.chromium.org",
)


def issue_links(obj):
    links = {}
    for value in walk_json(obj):
        if not isinstance(value, str):
            continue
        for url in re.findall(r"https?://[^\s<>\"'`]+", value):
            url = url.rstrip(".,);]")
            try:
                host = link_target(unescape(url)).hostname or ""
            except ValueError:
                continue
            if any(host == domain or host.endswith("." + domain) for domain in LINK_HOSTS):
                links[url] = None
    return list(links)


def issue_component(fields):
    for field in fields:
        if isinstance(field, list) and len(field) > 4 and field[4] == "Component Tags":
            for value in field[5:]:
                for tag in value if isinstance(value, list) else [value]:
                    if isinstance(tag, str) and ">" in tag and len(tag) < 200:
                        return tag
    return ""


def issue_reward(obj):
    # Field 1223135 can also appear as an unpopulated definition or a bare ID.
    for field in walk_json(obj):
        if not isinstance(field, list) or not field or field[0] != 1223135:
            continue
        if len(field) > 9 and field[9] not in (None, ""):
            return str(field[9])
        if len(field) > 4 and isinstance(field[4], (int, float)):
            return str(field[4])
    return ""


def parse_issue(data, issue_id):
    try:
        obj = data[0][1][22]
        meta = obj[2]
        status, priority = meta[2:4]
        title = meta[5]
    except (IndexError, KeyError, TypeError, ValueError) as exc:
        raise ValueError(f"unexpected issue JSON shape for #{issue_id}") from exc
    if not isinstance(title, str):
        raise ValueError(f"unexpected issue title for #{issue_id}")
    fields = meta[14] if len(meta) > 14 and isinstance(meta[14], list) else []
    description = obj[43] if len(obj) > 43 else None
    description = description[0] if isinstance(description, list) and description else None
    return {
        "id": issue_id,
        "title": title,
        "status": STATUS.get(status, str(status)) if isinstance(status, int) else str(status),
        "priority": f"P{priority - 1}" if type(priority) is int and 1 <= priority <= 4 else str(priority),
        "component": issue_component(fields),
        "reward": issue_reward(obj),
        "description": description if isinstance(description, str) else "",
        "links": issue_links(obj),
    }


def get_issue(reference):
    """Return public issue details for an issue number or Chromium issue URL."""
    issue_id = parse_issue_id(reference)
    if issue_id is None:
        raise ValueError("bad issue id: expected an issue number or Chromium issue URL")
    data = cached(cache_key("issue", issue_id), lambda: request_json(f"{ISSUES_URL}/action/issues/{issue_id}"))
    return parse_issue(data, issue_id)


def cmd_get(args):
    issue = get_issue(args.issue_id)
    if args.json:
        print(json.dumps(issue, indent=2))
        return
    print("#{id}  {title}".format(**issue))
    summary = "Status: {status}   Priority: {priority}".format(**issue)
    if issue["component"]:
        summary += "   Component: " + issue["component"]
    print(summary)
    if issue["reward"]:
        print("Reward: $" + issue["reward"])
    print(f"URL: {ISSUES_URL}/issues/{issue['id']}")
    if issue["description"]:
        print("\n--- description ---\n" + issue["description"].strip())
    if issue["links"]:
        print("\n--- links ---", *issue["links"], sep="\n")


class SearchLinks(HTMLParser):
    def reset(self):
        super().reset()
        self.links = []
        self.href = None
        self.title = []

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            attrs = dict(attrs)
            if "result-link" in (attrs.get("class") or "").split():
                self.href = attrs.get("href")
                self.title = []

    def handle_data(self, data):
        if self.href:
            self.title.append(data)

    def handle_endtag(self, tag):
        if tag == "a" and self.href:
            self.links.append((self.href, "".join(self.title).strip()))
            self.href = None


def format_search_results(links, limit, all_sites, *, base_url=""):
    results = {}
    for href, title in links:
        with suppress(ValueError):
            parts = link_target(urllib.parse.urljoin(base_url, href))
            if parts.scheme not in ("http", "https") or not parts.hostname:
                continue
            issue_id = issue_id_from_parts(parts)
            url = parts.geturl()
            if issue_id or all_sites:
                results.setdefault(issue_id or url, {"url": url, "title": title})
    return list(results.values())[:limit]


def ddg_search(query, limit=10, all_sites=False):
    q = query if all_sites else f"site:issues.chromium.org {query}"
    key = cache_key("ddg-all" if all_sites else "ddg", f"{q}|{limit}")

    def fetch():
        parser = SearchLinks()
        parser.feed(request_text(DDG_URL, data=urllib.parse.urlencode({"q": q}).encode()))
        parser.close()
        return format_search_results(parser.links, limit, all_sites, base_url=DDG_URL)

    # A challenge page can look like a successful HTTP response with no hits.
    return cached(key, fetch, cache_empty=False)


def tavily_search(query, limit, all_sites):
    payload = {
        "query": query, "search_depth": "basic", "chunks_per_source": 3,
        "max_results": min(max(limit, 8), 20),
    }
    if not all_sites:
        payload["include_domains"] = ["issues.chromium.org"]

    def fetch():
        # Match the keyless request sent by OpenCode v2.5.1.
        data = request_json(TAVILY_URL, data=json.dumps(payload).encode(), timeout=12, retries=0, headers={
            "Accept": "application/json",
            "Content-Type": "application/json",
            "User-Agent": "opencode/latest/2.5.1/cli",
            "X-Client-Name": "opencode2",
            "X-Tavily-Access-Mode": "keyless",
        })
        if not isinstance(data, dict) or not isinstance(data.get("results"), list):
            raise ValueError("unexpected Tavily search response")
        links = ((result["url"], result.get("title") or "") for result in data["results"]
                 if isinstance(result, dict) and isinstance(result.get("url"), str))
        return format_search_results(links, limit, all_sites)

    key = cache_key("tavily-all" if all_sites else "tavily", f"{query}|{limit}")
    return cached(key, fetch, cache_empty=False)


def search_issues(query, limit=10, all_sites=False):
    if limit <= 0:
        return []
    with suppress(*REQUEST_ERRORS):
        results = tavily_search(query, limit, all_sites)
        if results:
            return results
    return ddg_search(query, limit, all_sites)


def show_issue_search(query, limit, all_sites=False):
    results = search_issues(query, limit, all_sites)
    if not results:
        query = query if all_sites else "site:issues.chromium.org " + query
        print(f"No issue results from Tavily or DuckDuckGo (try the `websearch` tool with: {query})")
    for result in results:
        issue_id = parse_issue_id(result["url"])
        print(f"#{issue_id}" if issue_id else "", result["title"], result["url"], sep="\t")


def gerrit_search(query, limit=10, include_open=False):
    q = query if include_open else "status:merged " + query
    params = urllib.parse.urlencode([("q", q), ("n", limit), *GERRIT_OPTIONS])
    return cached(cache_key("gerrit", params), lambda: request_json(f"{GERRIT_URL}/changes/?{params}"))


def change_message(change):
    revisions = change.get("revisions") or {}
    revision = revisions.get(change.get("current_revision")) or next(iter(revisions.values()), {})
    return (revision.get("commit") or {}).get("message") or ""


def change_url(change):
    return f"{GERRIT_URL}/c/{change.get('project')}/+/{change.get('_number')}"


def show_changes(changes, *, show_project=False):
    for change in changes:
        columns = [change.get("_number"), change.get("status"), change.get("subject")]
        if show_project:
            columns.insert(1, change.get("project"))
        bug = next((line.strip() for line in change_message(change).splitlines()
                    if re.match(r"(?i)\s*bug:", line)), "")
        if bug:
            columns.append(bug)
        print(*columns, sep="\t")
        if show_project:
            print("  " + change_url(change))


def show_patches(query, limit, include_open=False):
    changes = gerrit_search(query, limit, include_open)
    if changes:
        show_changes(changes, show_project=True)
    else:
        print(f"No Gerrit changes for: {query}")
        print("Try a shorter/keyword query, or `search` to find the issue first.")


def fetch_change(change):
    change = str(change)
    path = urllib.parse.quote(change, safe="")
    params = urllib.parse.urlencode(GERRIT_OPTIONS)
    return cached(cache_key("change", change), lambda: request_json(f"{GERRIT_URL}/changes/{path}?{params}"))


def fetch_patch(change):
    change = str(change)
    key = CACHE / f"patch-{change.replace('/', '_')}.txt"
    path = urllib.parse.quote(change, safe="")

    def fetch():
        raw = request_text(f"{GERRIT_URL}/changes/{path}/revisions/current/patch")
        with suppress(ValueError):
            return decode_patch(raw)
        return raw

    return cached(key, fetch, as_json=False)


def decode_patch(raw):
    return base64.b64decode("".join(raw.split()), validate=True).decode("utf-8", "replace")


def diff_files(patch):
    return re.split(r"(?m)^diff --git ", patch)[1:]


def cmd_patch(args):
    c = fetch_change(args.change)
    msg = change_message(c)
    print(f"{c.get('_number')}  {c.get('subject')}")
    print(f"{c.get('project')}  {c.get('status')}  {change_url(c)}")
    if msg:
        print("\n--- commit message ---\n" + msg.strip())
    patch = fetch_patch(args.change)
    if args.file:
        picked = [chunk for chunk in diff_files(patch) if args.file in chunk.partition("\n")[0]]
        if not picked:
            print(f"\nNo diff for file containing: {args.file}")
            return
        patch = "".join("diff --git " + x for x in picked)
    print("\n--- patch ---\n" + patch[:120000])


@contextmanager
def report_request_error(source):
    try:
        yield
    except REQUEST_ERRORS as error:
        print(f"({source} failed: {error})")


def cmd_for_issue(args):
    issue = get_issue(args.issue_id)
    issue_id, title = issue["id"], issue["title"]
    print(f"# {issue_id}: {title}\n")
    print("--- duplicate / existing issue search ---")
    with report_request_error("issue search"):
        show_issue_search(title, limit=5)
    print("\n--- candidate patches (Gerrit, merged) ---")
    with report_request_error("gerrit"):
        for query in (f"bug:{issue_id}", f"message:{issue_id}"):
            changes = gerrit_search(query, args.limit)
            if changes:
                print(f"query: {query}\n")
                show_changes(changes, show_project=True)
                break
        else:
            if title.strip():
                escaped_title = title.replace("\\", "\\\\").replace('"', '\\"')
                query = f'subject:"{escaped_title}"'
                print(f"query: {query}\n")
                show_patches(query, args.limit)
            else:
                print(f"No Gerrit changes for #{issue_id}.")
    if issue["links"]:
        print("\n--- links in issue ---", *issue["links"], sep="\n")


def gitiles_commits(repo_url, scan):
    params = {"format": "JSON"}
    while scan > 0:
        params["n"] = min(scan, 100)
        log = request_json(f"{repo_url}/+log/HEAD?{urllib.parse.urlencode(params)}")
        commits = log["log"]
        yield from commits[:scan]
        if not commits or not log.get("next"):
            return
        params["s"] = log["next"]
        scan -= len(commits)


def changes_occurrences(patch, query):
    # Like git -S, compare removed and added occurrences per file.
    for diff in diff_files(patch):
        lines = diff.partition("\n@@ ")[2].splitlines()[1:]
        added = sum(line[1:].count(query) for line in lines if line.startswith("+"))
        removed = sum(line[1:].count(query) for line in lines if line.startswith("-"))
        if added != removed:
            return True
    return False


def gitiles_history(query, repo, since, code, scan):
    if not query:
        return
    repo = {"chromium-sparse": "chromium/src", "devtools-frontend": "devtools/devtools-frontend"}.get(repo, repo)
    if not re.fullmatch(r"[\w.-]+(?:/[\w.-]+)*", repo) or {".", ".."}.intersection(repo.split("/")):
        raise ValueError("expected a Gitiles repository name, such as chromium/src")
    repo_url = f"{GITILES_URL}/{urllib.parse.quote(repo)}"
    candidates = []
    for commit in gitiles_commits(repo_url, scan):
        message = commit["message"]
        committed = datetime.strptime(commit["committer"]["time"], "%a %b %d %H:%M:%S %Y").date()
        if since and committed < since:
            continue
        sha = commit["commit"]
        subject = message.partition("\n")[0]
        row = f"{sha[:12]}\t{committed}\t{subject}"
        if query in message:
            yield row
        elif code and len(commit["parents"]) <= 1:
            candidates.append((sha, row))
    for sha, row in candidates:
        patch = decode_patch(request_text(f"{repo_url}/+/{sha}%5E!?format=TEXT"))
        if changes_occurrences(patch, query):
            yield row


def cmd_history(args):
    print(f"# history: {args.query}")
    print("\n--- Gerrit (merged + open) ---")
    with report_request_error("gerrit"):
        changes = gerrit_search(args.query, args.limit, include_open=True)
        if changes:
            show_changes(changes)
        else:
            print("(no Gerrit changes)")

    print(f"\n--- Gitiles: {args.repo} (up to {args.scan} default-branch commits) ---")
    with report_request_error("Gitiles"):
        found = False
        rows = gitiles_history(args.query, args.repo, args.since, args.code, args.scan)
        for row in islice(rows, max(0, args.limit)):
            print(row)
            found = True
        if not found:
            print("(no matching commits in the scanned history)")

    if args.web:
        print("\n--- issue web search (best effort) ---")
        with report_request_error("web search"):
            show_issue_search(args.query, args.limit)


def main():
    p = argparse.ArgumentParser(description="Search Chromium issues and patches")
    sub = p.add_subparsers(required=True)

    g = sub.add_parser("get", help="read a public Buganizer issue")
    g.add_argument("issue_id", help="issue number or Chromium issue URL")
    g.add_argument("--json", action="store_true")
    g.set_defaults(func=cmd_get)

    s = sub.add_parser("search", help="search for issues via Tavily or DuckDuckGo Lite")
    s.add_argument("query")
    s.add_argument("--limit", type=int, default=10)
    s.add_argument("--all", action="store_true", help="search all sites, not just issues.chromium.org")
    s.set_defaults(func=lambda args: show_issue_search(args.query, args.limit, args.all))

    pt = sub.add_parser("patches", help="search Gerrit changes")
    pt.add_argument("query")
    pt.add_argument("--limit", type=int, default=10)
    pt.add_argument("--open", action="store_true", help="include open changes (default merged only)")
    pt.set_defaults(func=lambda args: show_patches(args.query, args.limit, args.open))

    pc = sub.add_parser("patch", help="show a Gerrit change and its diff")
    pc.add_argument("change")
    pc.add_argument("--file", default="")
    pc.set_defaults(func=cmd_patch)

    fi = sub.add_parser("for-issue", help="look for related issues and patches")
    fi.add_argument("issue_id", help="issue number or Chromium issue URL")
    fi.add_argument("--limit", type=int, default=5)
    fi.set_defaults(func=cmd_for_issue)

    hi = sub.add_parser("history", help="search Gerrit and Gitiles commit history")
    hi.add_argument("query")
    hi.add_argument("--limit", type=int, default=5)
    hi.add_argument("--since", type=date.fromisoformat, metavar="YYYY-MM-DD",
                    help="only show Gitiles commits from this date onward")
    hi.add_argument("--repo", default="chromium/src", help="Gitiles repository (default: chromium/src)")
    hi.add_argument("--scan", type=int, default=100, help="maximum Gitiles commits to check (default: 100)")
    hi.add_argument("--code", action="store_true",
                    help="also check scanned Gitiles diffs for added or removed text")
    hi.add_argument("--web", action="store_true",
                    help="also run the best-effort issue web search")
    hi.set_defaults(func=cmd_history)

    args = p.parse_args()
    try:
        args.func(args)
    except urllib.error.HTTPError as e:
        print(f"HTTP {e.code}: {e.url}", file=sys.stderr)
        sys.exit(1)
    except REQUEST_ERRORS as e:
        print(e, file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)


if __name__ == "__main__":
    main()
