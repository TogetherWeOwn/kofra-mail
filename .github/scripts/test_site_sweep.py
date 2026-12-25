#!/usr/bin/env python3
"""Delete finished parallel test sites on Cloudflare. No AI, stdlib only.

Test sites live on *.workers.dev only. Failed deletions, including nonempty
buckets, need operator review. The sweep never changes bucket lifecycle rules.

Owner tag = name prefix. Every test-site resource is named
    ts-<project>-<key>[-<role>]
where <key> is `pr<N>` for a pull request or a row slug of lower-case
letters and digits only (no hyphens: the first hyphen after the key starts
the role). A site's Workers, D1 databases, R2 buckets and queues, the
only resource types Mail binds, share the `ts-<project>-<key>` prefix.
The sweep can only attempt deletion of listed resources. Verify teardown
separately against the IDs recorded at provisioning.

A site is due for cleanup when ANY of:
  * its PR is merged or closed;
  * nothing under it changed for --idle-hours (default 24);
  * it is older than --max-hours (default 72), counted from first creation;
    a longer-lived site is deleted and recreated, never kept.
A test site with a custom domain stops the sweep before any resource changes.
A denied listing or a detectable gap or contradiction stops the sweep too.

Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, GITHUB_TOKEN (PR lookups),
GITHUB_REPOSITORY. Dry run unless --apply. --inventory-check needs only the
Cloudflare pair, sends only GET requests and prints only totals.
"""
import argparse, datetime as dt, json, os, re, sys, urllib.error, urllib.parse, urllib.request
from http.client import HTTPException

CF = "https://api.cloudflare.com/client/v4"

class SweepError(RuntimeError):
    pass

def listing_error(path, code, body):
    errors = body.get("errors") if isinstance(body, dict) else None
    provider = errors[0].get("code") if isinstance(errors, list) and errors and isinstance(errors[0], dict) else None
    return SweepError(f"GET {path} failed (HTTP {code}" + (f", code {provider})" if type(provider) is int else ")"))

def unique_object(pairs):
    # JSON decoding has already resolved escapes in the names at this point.
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate JSON name")
    return obj

def invalid_constant(value):
    raise ValueError("invalid JSON number")

def cf_success(body, path):
    if not isinstance(body, dict) or body.get("success") is not True:
        return False
    # Only Queues makes the errors and messages arrays optional.
    default = [] if path == "queues" else None
    messages = body.get("messages", default)
    if body.get("errors", default) != [] or not isinstance(messages, list):
        return False
    if path in ("r2/buckets", "queues"):
        return all(isinstance(message, str) for message in messages)
    for message in messages:
        if (not isinstance(message, dict) or type(message.get("code")) is not int
                or message["code"] < 1000 or not isinstance(message.get("message"), str)):
            return False
        if path.startswith("workers/"):
            source = message.get("source", {})
            if (not isinstance(message.get("documentation_url", ""), str)
                    or not isinstance(source, dict) or not isinstance(source.get("pointer", ""), str)):
                return False
    return True

def listing_success(body, path):
    if (LISTINGS[path].get("null_diagnostics") and isinstance(body, dict)
            and all(field in body and body[field] is None for field in ("errors", "messages"))):
        body = {**body, "errors": [], "messages": []}
    return cf_success(body, path)

def http(method, url, token, body=None, ctype="application/json"):
    data = None if body is None else (body if isinstance(body, bytes) else json.dumps(body).encode())
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    if data is not None:
        req.add_header("Content-Type", ctype)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            status, raw = r.status, r.read()
    except urllib.error.HTTPError as e:
        status, raw = e.code, e.read()
    # Only an empty byte stream can represent a bodyless Worker deletion.
    if raw == b"":
        return status, raw
    try:
        return status, json.loads(raw, object_pairs_hook=unique_object, parse_constant=invalid_constant)
    except (ValueError, RecursionError):
        return status, None

def ts(s):
    if not s:
        return None
    s = s.replace("Z", "+00:00")
    s = re.sub(r"\.(\d{6})\d+", r".\1", s)
    d = dt.datetime.fromisoformat(s)
    return d if d.tzinfo else d.replace(tzinfo=dt.timezone.utc)

# What each list endpoint returns, from Cloudflare's API reference. Worker scripts
# and Worker domains take no paging parameters, so one reply is the whole listing.
# D1 and queues page by number and every result_info field is optional. R2 pages
# by cursor and must report total_count. Each signal a reply carries votes on
# whether the listing is finished, and get_all ends only when every vote agrees.
# Successful domain and queue listings can send errors and messages both as null.
LISTINGS = {
    "workers/domains": {"paging": "none", "name": "service", "id": "id", "null_diagnostics": True},
    "workers/scripts": {"paging": "none", "name": "id", "id": "id", "kind": "worker",
                        "created": "created_on", "modified": "modified_on"},
    "d1/database": {"paging": "page", "name": "name", "id": "uuid", "kind": "d1", "created": "created_at"},
    "r2/buckets": {"paging": "cursor", "name": "name", "id": "name", "kind": "r2", "created": "creation_date"},
    # The empty page past the last queue can report zero for both totals.
    "queues": {"paging": "page", "name": "queue_name", "id": "queue_id", "kind": "queue",
               "created": "created_on", "modified": "modified_on", "past_end": "zero totals", "null_diagnostics": True},
}
MAX_PAGES = 1000
MINIMUM = {"count": 0, "page": 1, "per_page": 1, "total_count": 0, "total_pages": 0}

def metadata(info, path):
    if not isinstance(info, dict):
        raise SweepError(f"GET {path} returned unreadable result_info")
    meta = {key: info.get(key) for key in MINIMUM}
    for key, low in MINIMUM.items():
        if key in info and (type(meta[key]) is not int or meta[key] < low):
            raise SweepError(f"GET {path} returned unreadable {key}")
    meta["cursor"] = info.get("cursor")
    if meta["cursor"] is not None and not isinstance(meta["cursor"], str):
        raise SweepError(f"GET {path} returned unreadable cursor")
    return meta

class Cloudflare:
    def __init__(self, token, account, http=http):
        self.t, self.a, self.http = token, account, http
    def get_all(self, path):
        """Return the rows the provider lists. Reject errors and inconsistent pagination.

        A silently omitted row can still leave every reported count and page consistent.
        """
        spec = LISTINGS[path]
        rows, ids, cursors, fixed, page, cursor, inferred_size = [], set(), set(), None, 1, None, None
        count_means, ended = {"page rows", "total"}, False
        # One page past the end confirms a numbered listing, so the loop may read one more page than MAX_PAGES.
        for _ in range(MAX_PAGES + 1):
            params = {}
            if spec["paging"] == "page":
                params = {"page": page, "per_page": 100}
            elif spec["paging"] == "cursor":
                params = {"per_page": 100, **({"cursor": cursor} if cursor else {})}
            query = f"?{urllib.parse.urlencode(params)}" if params else ""
            code, body = self.http("GET", f"{CF}/accounts/{self.a}/{path}{query}", self.t)
            if code != 200 or not listing_success(body, path):
                raise listing_error(path, code, body)
            result = body.get("result")
            if path == "r2/buckets":
                result = result.get("buckets") if isinstance(result, dict) else None
            if not isinstance(result, list):
                raise SweepError(f"GET {path} returned an unreadable listing")
            if spec["paging"] == "cursor" and "result_info" not in body:
                raise SweepError(f"GET {path} returned no result_info")
            meta = metadata(body.get("result_info", {}), path)
            for row in result:
                ident, name = (row.get(spec["id"]), row.get(spec["name"])) if isinstance(row, dict) else (None, None)
                if not (isinstance(ident, str) and ident and isinstance(name, str) and name):
                    raise SweepError(f"GET {path} returned a row without its name or identifier")
                if ident in ids:
                    raise SweepError(f"GET {path} returned overlapping pages")
                ids.add(ident)
            if ended and result:
                raise SweepError(f"GET {path} returned rows on page {page} after ending on page {page - 1}")
            rows += result

            # Totals and page size describe the whole listing, so every reply must repeat them and report the same fields.
            total, pages, reported_size = meta["total_count"], meta["total_pages"], meta["per_page"]
            fields = {key for key, value in meta.items() if value is not None and key != "cursor"}
            if (ended and spec.get("past_end") == "zero totals" and (total, pages) == (0, 0)
                    and fixed is not None and None not in fixed[:2]):
                # Earlier pages already proved both totals, so the reset page keeps them for every check below.
                total, pages = fixed[0], fixed[1]
            if fixed not in (None, (total, pages, reported_size, fields)):
                raise SweepError(f"GET {path} changed its totals, page size or fields between pages")
            fixed = (total, pages, reported_size, fields)
            if spec["paging"] == "cursor" and total is None:
                raise SweepError(f"GET {path} returned no total_count")
            size = reported_size if reported_size is not None else inferred_size
            if meta["page"] not in (None, page):
                raise SweepError(f"GET {path} returned page {meta['page']} for page {page}")
            if size is not None and len(result) > size:
                raise SweepError(f"GET {path} returned more rows than its page size")
            if meta["count"] is not None:
                # The reference calls count a total; Cloudflare usually means this page's rows. Either way it must
                # mean the same thing on every reply.
                count_means &= {meaning for meaning, value in (("page rows", len(result)), ("total", total)) if meta["count"] == value}
                if not count_means:
                    raise SweepError(f"GET {path} counts {meta['count']} rows but returned {len(result)}")
            if meta["cursor"] and spec["paging"] != "cursor":
                raise SweepError(f"GET {path} returned a cursor it cannot follow")
            if total is not None and len(rows) > total:
                raise SweepError(f"GET {path} returned more rows than its total")
            if pages is not None and (page > max(pages, 1) + ended or (pages == 0 and rows) or (total == 0 and pages > 1)
                                      or (spec["paging"] == "page" and not result and total != 0 and page <= pages)
                                      or (total and not 1 <= pages <= total)
                                      or (total and reported_size and pages != -(-total // reported_size))):
                raise SweepError(f"GET {path} reported {pages} pages for {len(rows) if total is None else total} rows")

            # Each signal present votes; a reply ends the listing only when none says there is more.
            votes = {}
            if spec["paging"] == "none":
                votes["single reply"] = "done"
            if meta["cursor"]:
                votes["cursor"] = "more"
            elif spec["paging"] == "cursor":
                votes["cursor"] = "done"
            if total is not None:
                votes["total_count"] = "done" if len(rows) == total else "more"
            if pages is not None:
                votes["total_pages"] = "done" if page >= max(pages, 1) else "more"
            if spec["paging"] == "page" and not result:
                votes["empty page"] = "done"
            if spec["paging"] != "cursor" and size is not None and len(result) < size:
                votes["short page"] = "done"
            if len(set(votes.values())) > 1:
                raise SweepError(f"GET {path} disagrees about completion: "
                                 + ", ".join(f"{signal} says {vote}" for signal, vote in sorted(votes.items())))
            if "done" in votes.values():
                # A truncated page looks like a short last page, so a numbered listing ends only where the next is empty.
                if ended or spec["paging"] != "page":
                    return rows
                ended = True
            elif spec["paging"] == "cursor":
                if meta["cursor"] in cursors:
                    raise SweepError(f"GET {path} repeated a cursor")
                cursors.add(meta["cursor"])
                cursor = meta["cursor"]
            else:
                inferred_size = inferred_size or len(result)
            page += 1
        raise SweepError(f"GET {path} did not finish within {MAX_PAGES} pages")
    def delete(self, path):
        return self.http("DELETE", f"{CF}/accounts/{self.a}/{path}", self.t)

def timestamp(row, key, path):
    value = row.get(key) if key else None
    if value is None:
        return None
    if isinstance(value, str):
        try:
            return ts(value)
        except ValueError:
            pass
    raise SweepError(f"GET {path} returned an unreadable timestamp")

def inventory(cf, prefix):
    """Listed resources in the test-site namespace, grouped by the caller."""
    items = []
    for path, spec in LISTINGS.items():
        if "kind" not in spec:
            continue
        for row in cf.get_all(path):
            if row[spec["name"]].startswith(prefix):
                if spec["kind"] == "r2" and not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", row["name"][len(prefix):]):
                    raise SweepError("GET r2/buckets returned an invalid test bucket name")
                if spec["kind"] == "queue" and not (
                        re.fullmatch(r"[a-f0-9]{32}", row["queue_id"])
                        and re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", row["queue_name"][len(prefix):])):
                    raise SweepError("GET queues returned an invalid test queue identity")
                if spec["kind"] == "worker" and not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", row["id"][len(prefix):]):
                    raise SweepError("GET workers/scripts returned an invalid test Worker name")
                item = {"kind": spec["kind"], "name": row[spec["name"]], "id": row[spec["id"]],
                        "created": timestamp(row, spec["created"], path),
                        "modified": timestamp(row, spec.get("modified"), path)}
                if spec["kind"] == "queue":
                    item.update({k: row[k] for k in ("consumers_total_count", "consumers") if k in row})
                items.append(item)
    return items

def site_key(name, prefix):
    return prefix + name[len(prefix):].split("-")[0]

def pr_state(repo, number, token, http=http):
    code, body = http("GET", f"https://api.github.com/repos/{repo}/pulls/{number}", token)
    if code != 200 or not isinstance(body, dict) or body.get("state") not in ("open", "closed"):
        raise SweepError(f"GitHub PR lookup failed (HTTP {code})")
    merged = timestamp(body, "merged_at", "GitHub PR") is not None
    if body.get("merged", merged) is not merged or (merged and body["state"] != "closed"):
        raise SweepError("GitHub PR lookup returned conflicting merge information")
    return "merged" if merged else body["state"]

def decide(groups, now, idle_h, max_h, pr_lookup):
    """groups: key -> items. Returns key -> reason for keys to delete."""
    out = {}
    for key, items in groups.items():
        times_c = [i["created"] for i in items if i["created"]]
        times_m = [i["modified"] or i["created"] for i in items if (i["modified"] or i["created"])]
        m = re.search(r"-pr(\d+)$", key)
        state = pr_lookup(int(m.group(1))) if m else None
        if m and state not in ("open", "merged", "closed"):
            raise SweepError("Cannot verify pull request state")
        if state in ("merged", "closed"):
            out[key] = f"PR {state}"
        elif times_c and now - min(times_c) > dt.timedelta(hours=max_h):
            out[key] = f"older than {max_h} h"
        elif times_m and now - max(times_m) > dt.timedelta(hours=idle_h):
            out[key] = f"idle over {idle_h} h"
    return out

ORDER = {"worker": 0, "queue": 1, "d1": 2, "r2": 3}

def consumer_identity(consumer, queue, workers):
    if not isinstance(consumer, dict) or consumer.get("type") != "worker":
        return None
    if consumer.get("queue_name") != queue["name"] or consumer.get("queue_id", queue["id"]) != queue["id"]:
        return None
    ident, owner = consumer.get("consumer_id"), consumer.get("script_name")
    if not isinstance(ident, str) or not re.fullmatch(r"[a-f0-9]{32}", ident):
        return None
    if not isinstance(owner, str) or owner not in workers:
        return None
    # Legacy aliases can corroborate the documented Worker identity, never supply it.
    if consumer.get("script", owner) != owner:
        return None
    if "service" in consumer or "environment" in consumer:
        if consumer.get("service") != owner or consumer.get("environment") != "production":
            return None
    return ident, owner

def detach_queue_consumers(cf, items):
    """Verify every queue for this site before detaching its first consumer."""
    workers = {item["id"] for item in items if item["kind"] == "worker"}
    queues = [item for item in items if item["kind"] == "queue"]
    if len({q["name"] for q in queues}) != len(queues):
        return False
    paths = {}
    for queue in queues:
        queue_id = queue["id"]
        path = f"queues/{queue_id}"
        status, body = cf.http("GET", f"{CF}/accounts/{cf.a}/{path}", cf.t)
        if status != 200 or not cf_success(body, "queues"):
            return False
        value = body.get("result")
        if (not isinstance(value, dict) or value.get("queue_id") != queue_id
                or value.get("queue_name") != queue["name"]):
            return False
        count = value.get("consumers_total_count")
        listed_count = queue.get("consumers_total_count", count)
        if type(count) is not int or count not in (0, 1) or type(listed_count) is not int or listed_count != count:
            return False
        consumers = value.get("consumers", [] if count == 0 else None)
        listed = queue.get("consumers", consumers)
        if not all(isinstance(rows, list) and len(rows) == count for rows in (consumers, listed)):
            return False
        if count:
            identity = consumer_identity(consumers[0], queue, workers)
            if identity is None or consumer_identity(listed[0], queue, workers) != identity:
                return False
            ident, _ = identity
            if ident in paths:
                return False
            paths[ident] = f"{path}/consumers/{ident}"
    for path in paths.values():
        status, body = cf.delete(path)
        if status != 200 or not cf_success(body, "queues") or body.get("result", {}) != {}:
            return False
    return True

def remove(cf, item):
    k = item["kind"]
    if k == "worker":
        code, body = cf.delete(f"workers/scripts/{item['id']}?force=true")
        ok = body == b"" or (cf_success(body, "workers/scripts") and body.get("result") is None)
    elif k == "d1":
        code, body = cf.delete(f"d1/database/{item['id']}")
        ok = cf_success(body, "d1/database") and "result" in body and body["result"] is None
    elif k == "queue":
        code, body = cf.delete(f"queues/{item['id']}")
        ok = cf_success(body, "queues") and body.get("result", {}) == {}
    elif k == "r2":
        code, body = cf.delete(f"r2/buckets/{item['id']}")
        ok = cf_success(body, "r2/buckets") and body.get("result") == {}
    else:
        raise ValueError(k)
    return code == 200 and ok, code

def custom_domain_breaches(cf, prefix):
    return [d for d in cf.get_all("workers/domains") if d["service"].startswith(prefix)]

class InventoryCheck(Cloudflare):
    """Read every listing through a client that refuses any method but GET, and keep only totals."""
    def __init__(self, cf):
        super().__init__(cf.t, cf.a, self.get_only)
        self.send, self.requests, self.listings = cf.http, 0, {}
    def get_only(self, method, url, token):
        if method != "GET":
            raise SweepError("the inventory check sends only GET requests")
        self.requests += 1
        status, body = self.send(method, url, token)
        self.replies.append(body)
        return status, body
    def get_all(self, path):
        self.replies = []
        rows = super().get_all(path)
        self.listings[path] = {
            "requests": len(self.replies), "rows": len(rows),
            "reported_total": self.replies[0].get("result_info", {}).get("total_count"),
            "null_diagnostics": sum(body.get("errors", ()) is None for body in self.replies)}
        return rows

def inventory_check(cf, prefix):
    cf = InventoryCheck(cf)
    try:
        breaches, items = custom_domain_breaches(cf, prefix), inventory(cf, prefix)
    except (OSError, HTTPException, ValueError):
        raise SweepError("a listing request failed, inventory incomplete") from None
    print(json.dumps({
        "inventory": "complete", "get_requests": cf.requests, "listings": cf.listings,
        "test_sites": len({site_key(item["name"], prefix) for item in items}),
        "test_resources": {kind: sum(item["kind"] == kind for item in items) for kind in ORDER},
        "test_worker_custom_domains": len(breaches)}, indent=2))
    return 2 if breaches else 0

def main(argv=None, cf=None, now=None, pr_lookup=None):
    try:
        return sweep(argv, cf, now, pr_lookup)
    except SweepError as e:
        print(f"Sweep stopped before any change: {e}", file=sys.stderr)
        return 1

def sweep(argv, cf, now, pr_lookup):
    ap = argparse.ArgumentParser()
    ap.add_argument("--project", required=True)
    mode = ap.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--inventory-check", action="store_true", help="read every listing with GET only and print totals")
    ap.add_argument("--idle-hours", type=float, default=24)
    ap.add_argument("--max-hours", type=float, default=72)
    ap.add_argument("--only", help="limit to one site key or resource name")
    a = ap.parse_args(argv)
    if a.inventory_check and a.only is not None:
        ap.error("--inventory-check covers every site, so it cannot take --only")
    if not 2 <= len(a.project) <= 20 or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", a.project):
        raise SystemExit("project must be 2-20 lower-case letters/digits with optional internal hyphens")
    prefix = f"ts-{a.project}-"
    cf = cf or Cloudflare(os.environ["CLOUDFLARE_API_TOKEN"], os.environ["CLOUDFLARE_ACCOUNT_ID"])
    if a.inventory_check:
        return inventory_check(cf, prefix)
    now = now or dt.datetime.now(dt.timezone.utc)
    if pr_lookup is None:
        repo, gh = os.environ.get("GITHUB_REPOSITORY", ""), os.environ.get("GITHUB_TOKEN", "")
        pr_lookup = (lambda n: pr_state(repo, n, gh)) if repo and gh else (lambda n: None)
    only = None
    if a.only is not None:
        if not a.only.startswith(prefix) or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", a.only[len(prefix):]):
            raise SystemExit(f"--only must name a site or resource starting with {prefix}")
        only = site_key(a.only, prefix)
    rc = 0
    for d in custom_domain_breaches(cf, prefix):
        if only and site_key(d["service"], prefix) != only:
            continue
        print("A test Worker has a custom domain. Sweep stopped before cleanup.")
        return 2
    groups = {only: []} if only else {}
    for i in inventory(cf, prefix):
        key = site_key(i["name"], prefix)
        if not only or key == only:
            groups.setdefault(key, []).append(i)
    if only and a.only != only and not any(item["name"] == a.only for item in groups[only]):
        raise SweepError("--only resource was not found in the selected site")
    doomed = decide({k: v for k, v in groups.items() if v}, now, a.idle_hours, a.max_hours, pr_lookup)
    for key in sorted(groups):
        kinds = ", ".join(f"{kind} {sum(i['kind'] == kind for i in groups[key])}" for kind in ORDER)
        print(f"{key}: {len(groups[key])} resources ({kinds}), " + (f"DELETE ({doomed[key]})" if key in doomed else "keep"))
    deleted = failed = 0
    for key, reason in doomed.items():
        try:
            if a.apply and not detach_queue_consumers(cf, groups[key]):
                print(f"{key}: FAILED to verify and detach this site's queue consumers")
                failed += 1
                continue
        except (OSError, HTTPException):
            print("  FAILED queue consumer request, outcome unknown", file=sys.stderr)
            return 1
        for it in sorted(groups[key], key=lambda i: ORDER[i["kind"]]):
            if not a.apply:
                print(f"  would delete {it['kind']} {it['name']}")
                continue
            try:
                ok, code = remove(cf, it)
            except (OSError, HTTPException):
                print(f"  FAILED {it['kind']} request, outcome unknown", file=sys.stderr)
                return 1
            detail = " not found, deletion unconfirmed" if code == 404 else ""
            print(f"  {'deleted' if ok else 'FAILED'} {it['kind']} {it['name']} ({code}){detail}")
            deleted += ok; failed += (not ok)
    if not any(groups.values()):
        print("No matches returned. Verify teardown separately using the account and each provisioned ID.")
    print(f"summary: {sum(1 for g in groups.values() if g)} test sites, {len(doomed)} due, {deleted} resources deleted, {failed} failed")
    if failed:
        rc = rc or 1
    return rc

if __name__ == "__main__":
    sys.exit(main())
