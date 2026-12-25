import datetime as dt, io, contextlib, itertools, json, unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs
import test_site_sweep as S

NOW = dt.datetime(2026, 12, 4, 15, 0, tzinfo=dt.timezone.utc)
QUEUE_ONE = "1" * 32
QUEUE_SIX = "6" * 32
CONSUMER = "c" * 32
def iso(h): return (NOW - dt.timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M:%S.123456789Z")

def worker_consumer(queue, worker, ident=CONSUMER):
    return {"type": "worker", "script_name": worker, "queue_name": queue, "consumer_id": ident}

class FakeCF:
    def __init__(self, scripts=(), d1=(), r2=(), domains=(), queues=()):
        self.data = {"workers/scripts": list(scripts), "d1/database": list(d1), "r2/buckets": list(r2),
                     "queues": list(queues), "workers/domains": list(domains)}
        self.deleted, self.a, self.t = [], "acct", "tok"
    def http(self, method, url, token, body=None, ctype=None):
        if method == "GET" and "/queues/" in url:
            queue = next(item for item in self.data["queues"] if item["queue_id"] == url.rsplit("/", 1)[-1])
            consumers = queue.get("consumers", [])
            return 200, {"success": True, "result": {**queue, "consumers": consumers, "consumers_total_count": len(consumers)}}
        return 200, {}
    def get_all(self, path): return self.data[path]
    def delete(self, path):
        self.deleted.append(path)
        if path.startswith("r2/buckets/") or "/consumers/" in path:
            return 200, success({})
        if path.startswith("queues/"):
            return 200, {"success": True}
        return 200, success(None)

def run(cf, *args, prs=None):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        rc = S.main(["--project", "kofra-mail", *args], cf=cf, now=NOW, pr_lookup=lambda n: (prs or {}).get(n, "open"))
    return rc, out.getvalue()

class T(unittest.TestCase):
    def test_merged_pr_site_deleted_with_all_resources(self):
        cf = FakeCF(scripts=[{"id": "ts-kofra-mail-pr42-api", "created_on": iso(1), "modified_on": iso(1)}],
                    d1=[{"name": "ts-kofra-mail-pr42-db", "uuid": "u1", "created_at": iso(1)}],
                    r2=[{"name": "ts-kofra-mail-pr42-files", "creation_date": iso(1)}])
        rc, out = run(cf, "--apply", prs={42: "merged"})
        self.assertEqual(rc, 0)
        self.assertEqual(cf.deleted, ["workers/scripts/ts-kofra-mail-pr42-api?force=true", "d1/database/u1", "r2/buckets/ts-kofra-mail-pr42-files"])
    def test_merged_pr_deletes_every_resource_type_in_order(self):
        cf = FakeCF(scripts=[{"id": "ts-kofra-mail-pr6-api", "created_on": iso(1), "modified_on": iso(1)}],
                    d1=[{"name": "ts-kofra-mail-pr6-db", "uuid": "u6", "created_at": iso(1)}],
                    r2=[{"name": "ts-kofra-mail-pr6-files", "creation_date": iso(1)}],
                    queues=[{"queue_name": "ts-kofra-mail-pr6-jobs", "queue_id": QUEUE_SIX, "created_on": iso(1), "modified_on": iso(1)},
                            {"queue_name": "example-jobs", "queue_id": "qother", "created_on": iso(900)}])
        rc, out = run(cf, "--apply", prs={6: "merged"})
        self.assertEqual(rc, 0)
        self.assertEqual(cf.deleted, ["workers/scripts/ts-kofra-mail-pr6-api?force=true", f"queues/{QUEUE_SIX}",
                                      "d1/database/u6", "r2/buckets/ts-kofra-mail-pr6-files"])
    def test_queue_only_site_deleted_when_old(self):
        cf = FakeCF(queues=[{"queue_name": "ts-kofra-mail-load-jobs", "queue_id": QUEUE_ONE, "created_on": iso(80), "modified_on": iso(80)}])
        run(cf, "--apply")
        self.assertEqual(cf.deleted, [f"queues/{QUEUE_ONE}"])
    def test_queue_consumer_detached_before_worker_and_queue(self):
        worker = "ts-kofra-mail-pr1-api"
        cf = FakeCF(scripts=[{"id": worker, "created_on": iso(2)}],
                    queues=[{"queue_name": "ts-kofra-mail-pr1-jobs", "queue_id": QUEUE_ONE,
                             "consumers": [worker_consumer("ts-kofra-mail-pr1-jobs", worker)]}])
        rc, _ = run(cf, "--apply", prs={1: "closed"})
        self.assertEqual(rc, 0)
        self.assertEqual(cf.deleted, [f"queues/{QUEUE_ONE}/consumers/{CONSUMER}",
                                      f"workers/scripts/{worker}?force=true", f"queues/{QUEUE_ONE}"])
    def test_other_sites_consumer_blocks_all_mutations(self):
        worker = "ts-kofra-mail-pr1-api"
        cf = FakeCF(scripts=[{"id": worker, "created_on": iso(2)}],
                    queues=[{"queue_name": "ts-kofra-mail-pr1-jobs", "queue_id": QUEUE_ONE,
                             "consumers": [worker_consumer("ts-kofra-mail-pr1-jobs", worker)]},
                            {"queue_name": "ts-kofra-mail-pr1-other", "queue_id": QUEUE_SIX,
                             "consumers": [worker_consumer("ts-kofra-mail-pr1-other", "ts-kofra-mail-pr2-api", "d" * 32)]}])
        rc, _ = run(cf, "--apply", prs={1: "closed"})
        self.assertEqual(rc, 1)
        self.assertEqual(cf.deleted, [])
    def test_open_recent_pr_kept(self):
        cf = FakeCF(scripts=[{"id": "ts-kofra-mail-pr7-api", "created_on": iso(2), "modified_on": iso(1)}])
        rc, out = run(cf, "--apply")
        self.assertEqual(cf.deleted, []); self.assertIn("keep", out)
    def test_idle_and_too_old_deleted(self):
        cf = FakeCF(scripts=[{"id": "ts-kofra-mail-invite-api", "created_on": iso(30), "modified_on": iso(25)},
                             {"id": "ts-kofra-mail-pr9-api", "created_on": iso(80), "modified_on": iso(1)}])
        run(cf, "--apply")
        self.assertEqual(sorted(cf.deleted), ["workers/scripts/ts-kofra-mail-invite-api?force=true", "workers/scripts/ts-kofra-mail-pr9-api?force=true"])
    def test_dry_run_deletes_nothing(self):
        cf = FakeCF(scripts=[{"id": "ts-kofra-mail-pr1-api", "created_on": iso(1), "modified_on": iso(1)}])
        rc, out = run(cf, prs={1: "closed"})
        self.assertEqual(cf.deleted, []); self.assertIn("would delete worker ts-kofra-mail-pr1-api", out)
    def test_other_projects_and_real_staging_untouched(self):
        cf = FakeCF(scripts=[{"id": "sonari-api-staging", "created_on": iso(500), "modified_on": iso(500)},
                             {"id": "ts-nntune-pr1-api", "created_on": iso(500), "modified_on": iso(500)}])
        run(cf, "--apply"); self.assertEqual(cf.deleted, [])
    def test_custom_domain_on_test_site_is_red(self):
        cf = FakeCF(scripts=[{"id": "ts-kofra-mail-pr3-api", "created_on": iso(1), "modified_on": iso(1)}],
                    domains=[{"id": "d1", "service": "ts-kofra-mail-pr3-api", "hostname": "x.example.test"}])
        rc, out = run(cf, "--apply")
        self.assertEqual(rc, 2); self.assertEqual(cf.deleted, [])
        self.assertNotIn("x.example.test", out)
    def test_only_limits_scope(self):
        cf = FakeCF(scripts=[{"id": "ts-kofra-mail-pr1-api", "created_on": iso(1), "modified_on": iso(1)},
                             {"id": "ts-kofra-mail-pr2-api", "created_on": iso(1), "modified_on": iso(1)}])
        run(cf, "--apply", "--only", "ts-kofra-mail-pr1", prs={1: "closed", 2: "closed"})
        self.assertEqual(cf.deleted, ["workers/scripts/ts-kofra-mail-pr1-api?force=true"])

def success(result, **fields):
    return {"success": True, "errors": [], "messages": [], "result": result, **fields}

class P(unittest.TestCase):
    def test_paging_follows_pages_and_cursor(self):
        calls = []
        def http(m, url, tok, body=None, ctype=None):
            calls.append(url)
            if "r2/buckets" in url:
                if "cursor=c1" in url:
                    return 200, page({"buckets": [{"name": "b2"}]}, total_count=2)
                return 200, page({"buckets": [{"name": "b1"}]}, cursor="c1", total_count=2)
            n = int(url.split("page=")[1].split("&")[0])
            return 200, page([{"name": f"d{i}", "uuid": f"u{i}"} for i in range((n-1)*100, min(n*100, 150))],
                             page=n, total_count=150)
        cf = S.Cloudflare("t", "a", http=http)
        self.assertEqual(len(cf.get_all("d1/database")), 150)
        self.assertEqual([b["name"] for b in cf.get_all("r2/buckets")], ["b1", "b2"])
        self.assertEqual(len(calls), 5)
    def test_keys_never_merge(self):
        p = "ts-kofra-mail-"
        self.assertEqual(S.site_key("ts-kofra-mail-pr1abc-api", p), "ts-kofra-mail-pr1abc")
        self.assertNotEqual(S.site_key("ts-kofra-mail-loginflow-api", p), S.site_key("ts-kofra-mail-loginv2-api", p))
    def test_naive_timestamp_is_utc(self):
        self.assertIsNotNone(S.ts("2026-12-04T10:00:00").tzinfo)
    def test_only_ignores_unrelated_domain_breach(self):
        cf = FakeCF(scripts=[{"id": "ts-kofra-mail-pr1-api", "created_on": iso(1), "modified_on": iso(1)}],
                    domains=[{"id": "d9", "service": "ts-kofra-mail-pr8-api", "hostname": "x.example.com"}])
        rc, out = run(cf, "--apply", "--only", "ts-kofra-mail-pr1", prs={1: "closed"})
        self.assertEqual(rc, 0); self.assertNotIn("workers/domains/d9", cf.deleted)

NAMES = {"workers/scripts": "id", "workers/domains": "service", "d1/database": "name", "r2/buckets": "name", "queues": "queue_name"}

class SyntheticAccount:
    """One Cloudflare account behind the real client: the HTTP layer is the only fake. It pages
    the way the API reference documents, at most `page_size` rows per page, so a request for
    100 rows can come back short. With `queue_ending="totals zeroed"` queues zero both totals past their last
    page. `override` maps a path to one reply or a list served in order; a reply may be a
    (status, body) pair."""
    def __init__(self, deny=(), override=None, page_size=100, queue_ending="totals repeated"):
        self.calls, self.deny, self.page_size, self.queue_ending = [], set(deny), page_size, queue_ending
        self.override = {path: list(reply) if isinstance(reply, list) else [reply] for path, reply in (override or {}).items()}
        self.lists = {
            "workers/scripts": [{"id": "ts-kofra-mail-pr90-web", "created_on": iso(2), "modified_on": iso(1)},
                                {"id": "ts-kofra-mail-recovery-api", "created_on": iso(3), "modified_on": iso(1)},
                                {"id": "example-backend", "created_on": iso(900), "modified_on": iso(900)},
                                {"id": "ts-example-pr1-api", "created_on": iso(900), "modified_on": iso(900)}],
            "d1/database": [{"name": "example-directory", "uuid": "u-example", "created_at": iso(900)},
                            {"name": "ts-kofra-mail-recovery-db", "uuid": "u-recovery", "created_at": iso(3)},
                            {"name": "ts-kofra-mail-other-db", "uuid": "u-other", "created_at": iso(3)}],
            "r2/buckets": [{"name": "example-storage", "creation_date": iso(900)},
                           {"name": "ts-kofra-mail-other-state", "creation_date": iso(3)},
                           {"name": "ts-kofra-mail-recovery-state", "creation_date": iso(3)}],
            "queues": [{"queue_name": "example-jobs", "queue_id": QUEUE_SIX, "created_on": iso(900), "modified_on": iso(900)},
                       {"queue_name": "ts-kofra-mail-recovery-jobs", "queue_id": QUEUE_ONE, "created_on": iso(3), "modified_on": iso(1)}],
            "workers/domains": [{"id": "dom1", "service": "example-web", "hostname": "mail.example.test"}],
        }
    def teardown(self, key):
        for path, rows in self.lists.items():
            rows[:] = [row for row in rows if not row[NAMES[path]].startswith(key + "-")]
    def http(self, method, url, token, body=None, ctype=None):
        self.calls.append((method, url))
        path, _, query = url.split("/accounts/acct/", 1)[1].partition("?")
        params = {k: v[0] for k, v in parse_qs(query).items()}
        if path in self.deny:
            return 403, {"success": False, "errors": [{"code": 10000, "message": "Authentication error"}], "result": None}
        if self.override.get(path):
            replies = self.override[path]
            reply = replies.pop(0) if len(replies) > 1 else replies[0]
            if isinstance(reply, Exception):
                raise reply
            return reply if isinstance(reply, tuple) else (200, reply)
        if method == "DELETE":
            return self.delete(path)
        if method != "GET" or path not in self.lists:
            return 500, {"success": False}
        rows, size = self.lists[path], min(int(params.get("per_page", 100)), self.page_size)
        if path == "workers/scripts":
            return 200, success(rows)
        if path == "workers/domains":
            return 200, page(rows, page=1, per_page=20, count=len(rows), total_count=len(rows), total_pages=1)
        if path == "r2/buckets":
            start = int(params.get("cursor", "0"))
            info = {"per_page": size, "total_count": len(rows)}
            if start + size < len(rows):
                info["cursor"] = str(start + size)
            return 200, page({"buckets": rows[start:start + size]}, **info)
        number = int(params["page"])
        chunk = rows[(number - 1) * size:number * size]
        info = {"page": number, "per_page": size, "count": len(chunk), "total_count": len(rows)}
        if path == "queues":
            info["total_pages"] = -(-len(rows) // size)
            if self.queue_ending == "totals zeroed" and number > max(info["total_pages"], 1):
                info.update(total_count=0, total_pages=0)
        return 200, page(chunk, **info)
    def delete(self, path):
        kind, _, ident = path.rpartition("/")
        ids = {"workers/scripts": "id", "d1/database": "uuid", "r2/buckets": "name", "queues": "queue_id"}
        rows = self.lists.get(kind, [])
        kept = [row for row in rows if row.get(ids.get(kind)) != ident]
        if len(kept) == len(rows):
            return 500, {"success": False}
        rows[:] = kept
        if kind == "queues":
            return 200, {"success": True}
        return 200, success({} if kind == "r2/buckets" else None)
    def mutations(self):
        return [call for call in self.calls if call[0] != "GET"]
    def requests(self, path):
        return [url for _, url in self.calls if f"/accounts/acct/{path}" in url]

def raw_reply(status, data):
    response = io.BytesIO(data)
    response.status = status
    error = HTTPError("https://example.test/", status, "fixture", {}, response) if status >= 400 else None
    with patch("urllib.request.urlopen", return_value=response, side_effect=error):
        return S.http("GET", "https://example.test/", "fixture")

def account_run(account, *args, prs=None, pr_lookup=None):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = S.main(["--project", "kofra-mail", *args], cf=S.Cloudflare("tok", "acct", http=account.http), now=NOW,
                    pr_lookup=pr_lookup or (lambda n: (prs or {}).get(n, "open")))
    return rc, out.getvalue(), err.getvalue()

def page(rows, **info):
    return success(rows, result_info=info)

NULL_DIAGNOSTICS = {"errors": None, "messages": None}
NULLABLE = ("workers/domains", "queues")

def with_nulls(reply):
    """The same reply as Cloudflare sends it when it has no diagnostics to list."""
    if isinstance(reply, dict) and reply.get("errors") == [] and reply.get("messages") == []:
        return {**reply, **NULL_DIAGNOSTICS}
    return reply

class NullDiagnosticsAccount(SyntheticAccount):
    """An account whose domain and queue listings send null for both diagnostics."""
    def http(self, method, url, token, body=None, ctype=None):
        status, reply = super().http(method, url, token, body, ctype)
        path = url.split("/accounts/acct/", 1)[1].partition("?")[0]
        return status, with_nulls(reply) if method == "GET" and path in NULLABLE else reply

D1_ROW = {"name": "ts-kofra-mail-pr90-db", "uuid": "u-pr90", "created_at": iso(1)}
BUCKET = {"name": "ts-kofra-mail-pr90-files", "creation_date": iso(1)}
RECOVERY_DB = {"name": "ts-kofra-mail-recovery-db", "uuid": "u-recovery"}
RECOVERY_QUEUE = {"queue_name": "ts-kofra-mail-recovery-jobs", "queue_id": QUEUE_ONE}
QUEUE_ROW = {"queue_name": "q", "queue_id": "q1"}
UNRELATED = ("pr90", "other", "example-backend", "u-example", "example-storage", "example-jobs", "ts-example", "mail.example.test")

OPTIONAL = ("total_count", "total_pages", "per_page", "count", "page")

def listing_server(path, n, size, keys, empty_pages=1, mutate=None, rows=None):
    """An honest provider for one listing, by its documented paging, reporting only `keys`.
    `mutate(reply, index)` may then break one reply."""
    spec = S.LISTINGS[path]
    rows = rows if rows is not None else [{spec["id"]: f"id{i}", spec["name"]: f"name{i}"} for i in range(n)]
    n = len(rows)
    replies = []
    def http(method, url, token):
        params = {k: v[0] for k, v in parse_qs(url.partition("?")[2]).items()}
        if spec["paging"] == "page":
            number = int(params["page"]); start = (number - 1) * size
        elif spec["paging"] == "cursor":
            start = int(params.get("cursor", "0")); number = start // size + 1
        else:
            start, number = 0, 1
        chunk = rows[start:start + size] if spec["paging"] != "none" else rows
        pages = -(-n // size) if n else empty_pages
        info = {"total_count": n, "total_pages": pages, "per_page": size, "count": len(chunk), "page": number}
        info = {k: v for k, v in info.items() if k in keys}
        if spec["paging"] == "cursor":
            info.pop("page", None)
            info["total_count"] = n
            if start + size < n:
                info["cursor"] = str(start + size)
        reply = success({"buckets": chunk} if path == "r2/buckets" else chunk)
        if info or spec["paging"] == "cursor":
            reply["result_info"] = info
        if mutate:
            reply = mutate(json.loads(json.dumps(reply)), len(replies))
        replies.append(reply)
        return 200, reply
    return rows, http, replies

def metadata_subsets(path):
    keys = [k for k in OPTIONAL if not (S.LISTINGS[path]["paging"] == "cursor" and k in ("page", "count"))]
    return [{k for i, k in enumerate(keys) if mask >> i & 1} for mask in range(1 << len(keys))]

def shapes(path):
    paging = S.LISTINGS[path]["paging"]
    for n in (0, 1, 3, 5):
        for size in ((100,) if paging == "none" else (1, 2, 100)):
            for keys in metadata_subsets(path):
                yield n, size, keys

def info_of(reply):
    return reply.setdefault("result_info", {})

def rows_of(reply):
    return reply["result"]["buckets"] if isinstance(reply["result"], dict) else reply["result"]

# Each contradiction applies to the reply at `index` and needs the listed metadata to be visible.
CONTRADICTIONS = {
    "total changes on a later page": (1, "total_count", lambda r: info_of(r).update(total_count=info_of(r)["total_count"] + 1)),
    "total disappears on a later page": (1, "total_count", lambda r: info_of(r).pop("total_count")),
    "total appears on a later page": (1, "-total_count", lambda r: info_of(r).update(total_count=99)),
    "page count changes on a later page": (1, "total_pages", lambda r: info_of(r).update(total_pages=info_of(r)["total_pages"] + 1)),
    "page size changes on a later page": (1, "per_page", lambda r: info_of(r).update(per_page=info_of(r)["per_page"] + 1)),
    "one more row promised": (0, "total_count", lambda r: info_of(r).update(total_count=info_of(r)["total_count"] + 1)),
    "one more page promised": (0, "total_pages", lambda r: info_of(r).update(total_pages=info_of(r).get("total_pages", 1) + 1)),
    "stray cursor on a page listing": (0, "", lambda r: info_of(r).update(cursor="next")),
    "wrong page echoed": (0, "page", lambda r: info_of(r).update(page=info_of(r)["page"] + 1)),
    "row count disagrees": (0, "count", lambda r: info_of(r).update(count=info_of(r)["count"] + 1)),
}

def contradiction_applies(path, n, size, keys, name):
    paging = S.LISTINGS[path]["paging"]
    index, needs, _ = CONTRADICTIONS[name]
    later_pages = -(-n // size) if paging != "none" else 1
    if index >= later_pages:
        return False
    if name == "stray cursor on a page listing":
        return paging != "cursor"
    if needs.startswith("-"):
        return needs[1:] not in keys and paging != "cursor"
    if paging == "cursor" and needs == "total_count":
        return True
    if name == "one more page promised" and paging != "cursor" and n == 0:
        return True
    return needs in keys and not (name == "page size changes on a later page" and paging == "none")

class Completion(unittest.TestCase):
    def test_honest_listings_complete_for_every_shape(self):
        checked = 0
        for path in S.LISTINGS:
            for n, size, keys in shapes(path):
                # An empty listing may call itself one page only alongside an explicit total of zero.
                for empty_pages in ((0, 1) if n == 0 and ("total_count" in keys or S.LISTINGS[path]["paging"] != "page") else (0,) if n == 0 else (1,)):
                    with self.subTest(path=path, rows=n, size=size, keys=sorted(keys), empty_pages=empty_pages):
                        rows, http, _ = listing_server(path, n, size, keys, empty_pages)
                        self.assertEqual(S.Cloudflare("t", "acct", http=http).get_all(path), rows)
                        checked += 1
        self.assertGreater(checked, 500)

    def test_every_contradiction_stops_for_every_shape(self):
        checked = 0
        for path in S.LISTINGS:
            for n, size, keys in shapes(path):
                for name, (index, _, change) in CONTRADICTIONS.items():
                    if not contradiction_applies(path, n, size, keys, name):
                        continue
                    with self.subTest(name, path=path, rows=n, size=size, keys=sorted(keys)):
                        mutate = lambda reply, i, index=index, change=change: (change(reply), reply)[1] if i == index else reply
                        _, http, _ = listing_server(path, n, size, keys, mutate=mutate)
                        with self.assertRaises(S.SweepError):
                            S.Cloudflare("t", "acct", http=http).get_all(path)
                        checked += 1
        self.assertGreater(checked, 1000)

    def test_a_lost_row_stops_unless_no_reply_can_show_it(self):
        """A dropped row is never served again, so the sweep can only see what the replies show: a total, a
        count, a page count, a page size, or later rows on the next numbered page. Every drop must stop the
        sweep, or else every later row was still read and the replies match an honest listing without the row
        exactly: the proof limit the guide states."""
        detected = unknowable = 0
        for path in S.LISTINGS:
            paging = S.LISTINGS[path]["paging"]
            for n, size, keys in shapes(path):
                pages = -(-n // size) if paging != "none" else 1
                for dropped in range(pages if n else 0):
                    with self.subTest(path=path, rows=n, size=size, keys=sorted(keys), page=dropped):
                        def drop(reply, i, dropped=dropped):
                            if i == dropped:
                                rows_of(reply).pop()
                            return reply
                        rows, served, replies = listing_server(path, n, size, keys, mutate=drop)
                        urls = []
                        def http(method, url, token):
                            urls.append(url)
                            return served(method, url, token)
                        try:
                            listed = S.Cloudflare("t", "acct", http=http).get_all(path)
                        except S.SweepError:
                            detected += 1
                            continue
                        lost = rows[min(n, (dropped + 1) * size) - 1] if paging != "none" else rows[-1]
                        self.assertEqual(listed, [row for row in rows if row is not lost])
                        self.assertTrue(any(
                            [honest("GET", url, "t")[1] for url in urls] == replies
                            for honest in (listing_server(path, n - 1, other, keys, empty, rows=listed)[1]
                                           for other in {*range(1, n + 1), size} for empty in (0, 1))))
                        unknowable += 1
        self.assertGreater(detected, 1300)
        self.assertLess(unknowable, detected // 5)

    def test_the_page_that_confirms_the_end_is_held_to_every_signal(self):
        """The empty page read past a numbered listing's end is evidence like any other page: a field it drops,
        changes or first discloses, a cursor, a row or a malformed reply stops the sweep, on honest listings and
        on listings that already lost a row."""
        checked = 0
        for path in [path for path, spec in S.LISTINGS.items() if spec["paging"] == "page"]:
            for n, size, keys in shapes(path):
                honest = {"total_count": n, "total_pages": -(-n // size) or 1, "per_page": size, "count": 0}
                wrong = {"total_count": n + 1, "total_pages": honest["total_pages"] + 1, "per_page": size + 1, "count": n + 1}
                changes = {"cursor": lambda r, page: info_of(r).update(cursor="next"),
                           "row": lambda r, page: rows_of(r).append({S.LISTINGS[path]["id"]: "late", S.LISTINGS[path]["name"]: "late"}),
                           "failure": lambda r, page: r.update(success=False),
                           "unreadable result": lambda r, page: r.update(result=None),
                           "unreadable metadata": lambda r, page: r.update(result_info=[])}
                for key in OPTIONAL:
                    if key in keys:
                        changes[f"{key} missing"] = lambda r, page, key=key: info_of(r).pop(key)
                        changes[f"{key} changed"] = lambda r, page, key=key: info_of(r).update(
                            {key: page - 1 if key == "page" else wrong[key]})
                    else:
                        changes[f"{key} first disclosed"] = lambda r, page, key=key: info_of(r).update(
                            {key: page if key == "page" else honest[key]})
                endings = {"totals repeated": lambda r: None, "totals zeroed": lambda r: info_of(r).update(total_count=0, total_pages=0)}
                for (dropped, (ending, end)) in itertools.product((None, *range(-(-n // size))), endings.items()):
                    def drop(reply, i, dropped=dropped):
                        if i == dropped:
                            rows_of(reply).pop()
                        return reply
                    _, http, replies = listing_server(path, n, size, keys, mutate=drop)
                    try:
                        S.Cloudflare("t", "acct", http=http).get_all(path)
                    except S.SweepError:
                        continue
                    probe = len(replies) - 1
                    def ended(reply, i, dropped=dropped, end=end, probe=probe):
                        reply = drop(reply, i, dropped)
                        if i == probe:
                            end(reply)
                        return reply
                    try:
                        S.Cloudflare("t", "acct", http=listing_server(path, n, size, keys, mutate=ended)[1]).get_all(path)
                    except S.SweepError:
                        continue
                    for name, change in changes.items():
                        with self.subTest(name, path=path, rows=n, size=size, keys=sorted(keys), dropped=dropped, ending=ending):
                            def mutate(reply, i, change=change, ended=ended, probe=probe):
                                reply = ended(reply, i)
                                if i == probe:
                                    change(reply, i + 1)
                                return reply
                            _, http, _ = listing_server(path, n, size, keys, mutate=mutate)
                            with self.assertRaises(S.SweepError):
                                S.Cloudflare("t", "acct", http=http).get_all(path)
                            checked += 1
        self.assertGreater(checked, 5000)

    def test_queues_may_zero_both_totals_past_the_end_only_after_proving_them(self):
        """Queues can report total_count 0 and total_pages 0 on the empty page past their end. D1 repeats its
        totals. A reset is accepted only on that page, only for queues, and only after the earlier pages reported
        both totals and met them. Anywhere else, or on a partial listing, it stops the sweep."""
        accepted = refused = 0
        for path in [path for path, spec in S.LISTINGS.items() if spec["paging"] == "page"]:
            for n, size, keys in shapes(path):
                for dropped in (None, *range(-(-n // size))):
                    def drop(reply, i, dropped=dropped):
                        if i == dropped:
                            rows_of(reply).pop()
                        return reply
                    rows, http, replies = listing_server(path, n, size, keys, mutate=drop)
                    try:
                        S.Cloudflare("t", "acct", http=http).get_all(path)
                    except S.SweepError:
                        continue
                    for at in range(len(replies)):
                        with self.subTest(path=path, rows=n, size=size, keys=sorted(keys), dropped=dropped, reset_on=at + 1):
                            def reset(reply, i, at=at, dropped=dropped):
                                reply = drop(reply, i, dropped)
                                if i == at:
                                    info_of(reply).update(total_count=0, total_pages=0)
                                return reply
                            cf = S.Cloudflare("t", "acct", http=listing_server(path, n, size, keys, mutate=reset)[1])
                            if path == "queues" and at == len(replies) - 1 and {"total_count", "total_pages"} <= keys:
                                self.assertEqual(cf.get_all(path), rows)
                                accepted += 1
                            else:
                                with self.assertRaises(S.SweepError):
                                    cf.get_all(path)
                                refused += 1
        self.assertGreater(accepted, 30)
        self.assertGreater(refused, 1000)

    def test_repeated_cursor_stops(self):
        for keys in metadata_subsets("r2/buckets"):
            with self.subTest(keys=sorted(keys)):
                def mutate(reply, i):
                    if i == 1:
                        reply["result_info"]["cursor"] = "1"
                    return reply
                _, http, _ = listing_server("r2/buckets", 5, 1, keys, mutate=mutate)
                with self.assertRaises(S.SweepError):
                    S.Cloudflare("t", "acct", http=http).get_all("r2/buckets")

class Inventory(unittest.TestCase):
    def test_ambiguous_raw_listing_stops_before_counts_or_changes(self):
        cases = [
            b'{"messages":[],"errors":[{"code":10000}],"success":true,"errors":[],"result":[]}',
            br'{"errors":[],"messages":[],"success":false,"succe\u0073s":true,"result":[]}',
            br'{"errors":[],"messages":[],"success":true,"result":[{"id":"private-value","\u0069d":"other"}]}',
            b'{"errors":[],"messages":[],"success":true,"result":[],"result_info":{"total_count":1,"total_count":0}}',
            b'{"errors":[],"success":true,"result":[],"messages":[42]}',
            b'{"errors":[],"success":true,"result":[],"messages":[{"code":true,"message":"private-value"}]}',
            b'{"errors":[],"success":true,"result":[],"messages":null}',
            b'{"errors":[],"messages":[],"success":true,"result":[],"extra":NaN}',
            b'{"errors":[],"messages":[],"success":true,"result":[],"extra":Infinity}',
            b'{"errors":[],"messages":[],"success":true,"result":[],"extra":-Infinity}',
            b'{"errors":[],"messages":[],"success":true,"result":[],"private-value":',
            b'\xffprivate-value',
        ]
        for data in cases:
            reply = raw_reply(200, data)
            for args in ((), ("--only", "ts-kofra-mail-pr90"), ("--apply",), ("--apply", "--only", "ts-kofra-mail-pr90")):
                with self.subTest(data=data, args=args):
                    account = SyntheticAccount(override={"workers/scripts": reply})
                    account.lists["r2/buckets"].append(BUCKET)
                    rc, out, err = account_run(account, *args, prs={90: "closed"})
                    self.assertEqual((rc, out, account.mutations()), (1, "", []))
                    self.assertIn("GET workers/scripts failed", err)
                    self.assertNotIn("private-value", err)

    def test_http_error_only_reports_an_unambiguous_code(self):
        for data, expected in [
            (b'{"errors":[{"code":10000,"message":"private-value"}]}', "HTTP 403, code 10000"),
            (br'{"errors":[{"code":10000,"co\u0064e":10008}]}', "HTTP 403"),
            (b'{"errors":[{"code":10000}],"errors":[{"code":10008}]}', "HTTP 403"),
            (b'private-value', "HTTP 403"),
        ]:
            account = SyntheticAccount(override={"queues": raw_reply(403, data)})
            rc, out, err = account_run(account, "--apply", prs={90: "closed"})
            self.assertEqual((rc, out, account.mutations()), (1, "", []))
            self.assertEqual(err, f"Sweep stopped before any change: GET queues failed ({expected})\n")

    def test_valid_raw_listing_accepts_distinct_objects_and_provider_messages(self):
        reply = raw_reply(200, br'{"success":true,"errors":[],"messages":[{"code":1000,"message":"info","source":{"pointer":"/id"}}],'
                               br'"result":[{"\u0069d":"ts-kofra-mail-pr90-web"},{"id":"other"}]}')
        account = SyntheticAccount(override={"workers/scripts": reply})
        rc, out, err = account_run(account, "--only", "ts-kofra-mail-pr90")
        self.assertEqual((rc, err, account.mutations()), (0, "", []))
        self.assertIn("1 resources (worker 1", out)

    def test_each_listing_checks_its_own_messages(self):
        notice = {"code": 1000, "message": "notice"}
        error = {"code": 10000, "message": "private-value"}
        for path in NAMES:
            strings = path in ("r2/buckets", "queues")
            body = page({"buckets": []} if path == "r2/buckets" else [], total_count=0)
            body["messages"] = ["notice"] if strings else [notice]
            account = SyntheticAccount(override={path: body})
            rc, _, err = account_run(account)
            self.assertEqual((rc, err, account.mutations()), (0, "", []), path)

            bad = [[error], ["notice", error]] if strings else [["notice"], [dict(notice, code=999)]]
            if path.startswith("workers/"):
                bad.extend([[dict(notice, documentation_url=False)], [dict(notice, source={"pointer": 42})]])
            cases = [dict(body, messages=messages) for messages in bad]
            if path != "queues":
                cases.extend({k: v for k, v in body.items() if k != field} for field in ("errors", "messages"))
            for reply in cases:
                for args in (("--only", "ts-kofra-mail-pr90"), ("--apply",)):
                    with self.subTest(path=path, reply=reply, args=args):
                        account = SyntheticAccount(override={path: raw_reply(200, json.dumps(reply).encode())})
                        account.lists["r2/buckets"].append(BUCKET)
                        rc, out, err = account_run(account, *args, prs={90: "closed"})
                        self.assertEqual((rc, out, account.mutations()), (1, "", []))
                        self.assertIn(f"GET {path} failed", err)
                        self.assertNotIn("private-value", err)

    def test_omitted_worker_and_removed_worker_give_the_same_inventory(self):
        account = SyntheticAccount()
        site = "ts-kofra-mail-pr90"
        worker = site + "-web"
        scripts = account.lists["workers/scripts"]
        account.override["workers/scripts"] = [success([])]
        rc, missing, err = account_run(account, "--only", site)
        self.assertEqual((rc, err), (0, ""))
        self.assertIn(worker, [row["id"] for row in scripts])
        self.assertIn("0 resources", missing)
        self.assertIn("Verify teardown separately", missing)

        account.override.clear()
        account.teardown(site)
        self.assertNotIn(worker, [row["id"] for row in scripts])
        self.assertEqual(account_run(account, "--only", site), (0, missing, ""))
        self.assertEqual(account.mutations(), [])

    def test_scoped_dry_run_counts_one_site_before_and_after_teardown(self):
        for queue_ending in ("totals repeated", "totals zeroed"):
            with self.subTest(queue_ending=queue_ending):
                account = SyntheticAccount(page_size=1, queue_ending=queue_ending)
                rc, out, err = account_run(account, "--only", "ts-kofra-mail-recovery", prs={90: "merged"})
                self.assertEqual((rc, err), (0, ""))
                self.assertEqual(out, "ts-kofra-mail-recovery: 4 resources (worker 1, queue 1, d1 1, r2 1), keep\n"
                                      "summary: 1 test sites, 0 due, 0 resources deleted, 0 failed\n")
                self.assertEqual(len(account.requests("d1/database")), 4)
                self.assertIn("page=4", account.requests("d1/database")[-1])
                self.assertEqual(len(account.requests("r2/buckets")), 3)
                self.assertIn("cursor=2", account.requests("r2/buckets")[-1])
                account.teardown("ts-kofra-mail-recovery")
                for args in ((), ("--apply",)):
                    rc, out, err = account_run(account, "--only", "ts-kofra-mail-recovery", *args)
                    self.assertEqual((rc, err), (0, ""))
                    self.assertEqual(out, "ts-kofra-mail-recovery: 0 resources (worker 0, queue 0, d1 0, r2 0), keep\n"
                                          "No matches returned. Verify teardown separately using the account and each provisioned ID.\n"
                                          "summary: 0 test sites, 0 due, 0 resources deleted, 0 failed\n")
                self.assertEqual(account.mutations(), [])

    def test_full_dry_run_accounts_for_every_test_site_and_nothing_else(self):
        account = SyntheticAccount(page_size=1)
        rc, out, err = account_run(account, prs={90: "merged"})
        self.assertEqual((rc, err), (0, ""))
        self.assertIn("ts-kofra-mail-pr90: 1 resources (worker 1, queue 0, d1 0, r2 0), DELETE (PR merged)", out)
        self.assertIn("ts-kofra-mail-recovery: 4 resources (worker 1, queue 1, d1 1, r2 1), keep", out)
        self.assertIn("ts-kofra-mail-other: 2 resources (worker 0, queue 0, d1 1, r2 1), keep", out)
        for unrelated in UNRELATED[2:]:
            self.assertNotIn(unrelated, out)
        self.assertEqual(account.mutations(), [])
        listed = {url.split("/accounts/acct/", 1)[1].split("?", 1)[0] for _, url in account.calls}
        self.assertEqual(listed, {"workers/domains", "workers/scripts", "d1/database", "r2/buckets", "queues"})

    def test_denied_listing_stops_before_any_change(self):
        for path in ("workers/domains", "workers/scripts", "d1/database", "r2/buckets", "queues"):
            for args in ((), ("--apply",)):
                with self.subTest(path=path, args=args):
                    account = SyntheticAccount(deny={path})
                    rc, out, err = account_run(account, *args, prs={90: "merged"})
                    self.assertEqual(rc, 1)
                    self.assertEqual(err, f"Sweep stopped before any change: GET {path} failed (HTTP 403, code 10000)\n")
                    self.assertEqual(out, "")
                    self.assertEqual(account.mutations(), [])

    def test_untrustworthy_listing_stops_before_any_change(self):
        cases = {
            "domain row without a service": ("workers/domains", page([{}]), "without its name"),
            "domain service not text": ("workers/domains", page([{"id": "d", "service": 7}]), "without its name"),
            "domain listing has more pages": ("workers/domains", page([], page=1, total_count=30, total_pages=2), "total_pages says more"),
            "script row without an id": ("workers/scripts", success([{"created_on": iso(1)}]), "without its name"),
            "script listed twice": ("workers/scripts", success([{"id": "a"}, {"id": "a"}]), "overlapping"),
            "unreadable script timestamp": ("workers/scripts", success([{"id": "ts-kofra-mail-pr90-web",
                                                                         "created_on": "yesterday"}]), "timestamp"),
            "no script result": ("workers/scripts", success(None), "unreadable listing"),
            "bucket count conflicts": ("r2/buckets", page({"buckets": []}, total_count=1), "total_count says more"),
            "bucket count not a number": ("r2/buckets", page({"buckets": [BUCKET]}, total_count="1"), "unreadable total_count"),
            "bucket count conflicts after a cursor": ("r2/buckets", [page({"buckets": [BUCKET]}, total_count=3, cursor="c1"),
                                                                     page({"buckets": [{"name": "b2"}]}, total_count=3)], "total_count says more"),
            "no bucket list": ("r2/buckets", page({}), "unreadable listing"),
            "bucket cursor not text": ("r2/buckets", page({"buckets": [BUCKET]}, total_count=1, cursor=5), "unreadable cursor"),
            "bucket cursor repeats": ("r2/buckets", [page({"buckets": [BUCKET]}, total_count=3, cursor="c1"),
                                                     page({"buckets": [{"name": "b2"}]}, total_count=3, cursor="c1")], "repeated a cursor"),
            "bucket pages overlap": ("r2/buckets", [page({"buckets": [BUCKET]}, total_count=2, cursor="c1"),
                                                    page({"buckets": [BUCKET]}, total_count=2)], "overlapping"),
            "queue total not a number": ("queues", page([], page=1, total_count="2"), "unreadable total_count"),
            "success with a provider error": ("workers/domains", {"success": True, "result": [],
                                                                    "errors": [{"code": 10000}]}, "failed (HTTP 200, code 10000)"),
            "queue listing not successful": ("queues", {"success": False, "result": []}, "failed (HTTP 200)"),
            "queue pages contradict total": ("queues", page([{"queue_name": "q", "queue_id": "q1"}], page=1, total_count=1,
                                                            total_pages=2), "reported 2 pages for 1 rows"),
            "d1 empty page without a total before its last": ("d1/database", page([], page=1, total_pages=2), "reported 2 pages for 0 rows"),
            "d1 echoes the wrong page": ("d1/database", page([D1_ROW], page=2, total_count=1), "page 2 for page 1"),
            "d1 ends early": ("d1/database", [page([D1_ROW], page=1, total_count=2), page([], page=2, total_count=2)],
                              "total_count says more"),
            "d1 total changes": ("d1/database", [page([D1_ROW], page=1, total_count=2),
                                                 page([{"name": "d", "uuid": "u2"}], page=2, total_count=3)], "changed its totals"),
            "d1 more rows than total": ("d1/database", page([D1_ROW, {"name": "d", "uuid": "u2"}], page=1, total_count=1),
                                        "more rows than its total"),
            "d1 pages overlap": ("d1/database", [page([D1_ROW], page=1, total_count=2), page([D1_ROW], page=2, total_count=2)],
                                 "overlapping"),
            "r2 total changes between cursor pages": ("r2/buckets", [page({"buckets": [{"name": "one"}]}, total_count=3, cursor="next"),
                                                                     page({"buckets": [{"name": "two"}]}, total_count=2)], "changed its totals"),
            "r2 total disappears": ("r2/buckets", [page({"buckets": [{"name": "one"}]}, total_count=2, cursor="next"),
                                                   page({"buckets": [{"name": "two"}]})], "changed its totals"),
            "r2 without result_info": ("r2/buckets", success({"buckets": []}), "no result_info"),
            "r2 without total_count": ("r2/buckets", page({"buckets": []}, per_page=100), "no total_count"),
            "r2 page larger than its size": ("r2/buckets", page({"buckets": [BUCKET, {"name": "b2"}]}, per_page=1, total_count=2),
                                             "more rows than its page size"),
            "d1 counts a row it did not send": ("d1/database", page([], page=1, count=1, total_count=0), "counts 1 rows"),
            "queue counts a row it did not send": ("queues", page([], page=1, count=1, total_count=0), "counts 1 rows"),
            "d1 total appears late": ("d1/database", [page([D1_ROW], page=1), page([{"name": "d", "uuid": "u2"}], page=2, total_count=5)],
                                      "changed its totals"),
            "d1 total disappears": ("d1/database", [page([D1_ROW], page=1, total_count=2), page([], page=2)], "changed its totals"),
            "queue page count mismatched": ("queues", page([{"queue_name": "q", "queue_id": "q1"}], page=1, per_page=1, total_count=1,
                                                           total_pages=3), "3 pages for 1 rows"),
            "queue pages change": ("queues", [page([{"queue_name": "q", "queue_id": "q1"}], page=1, total_count=2, total_pages=2),
                                              page([{"queue_name": "r", "queue_id": "q2"}], page=2, total_count=2, total_pages=1)],
                                   "changed its totals"),
            "queue empty page before last": ("queues", [page([{"queue_name": "q", "queue_id": "q1"}], page=1, total_pages=3),
                                                        page([], page=2, total_pages=3)], "reported 3 pages for 1 rows"),
            "d1 page is not a number": ("d1/database", page([D1_ROW], page="1", total_count=1), "unreadable page"),
            "d1 page size zero": ("d1/database", page([], page=1, per_page=0, total_count=0), "unreadable per_page"),
            "d1 negative count": ("d1/database", page([], page=1, count=-1), "unreadable count"),
            "d1 boolean total": ("d1/database", page([D1_ROW], page=1, total_count=True), "unreadable total_count"),
            "d1 result_info not an object": ("d1/database", success([], result_info=[]), "unreadable result_info"),
            "domain page two of one": ("workers/domains", page([], page=2, total_pages=1, total_count=0), "page 2 for page 1"),
            "domain total exceeds rows": ("workers/domains", page([], total_count=1), "total_count says more"),
            "d1 zero rows with two pages": ("d1/database", page([], page=1, total_count=0, total_pages=2), "2 pages for 0 rows"),
            "queue zero rows with two pages": ("queues", page([], page=1, total_count=0, total_pages=2), "2 pages for 0 rows"),
            "d1 rows in zero pages": ("d1/database", page([{"name": "one", "uuid": "one"}], page=1, total_count=1, total_pages=0), "0 pages for 1 rows"),
            "queue rows in zero pages": ("queues", page([{"queue_name": "one", "queue_id": "one"}], page=1, total_count=1, total_pages=0), "0 pages for 1 rows"),
            "r2 more pages promised": ("r2/buckets", page({"buckets": []}, total_count=0, total_pages=2), "2 pages for 0 rows"),
            "r2 another page after its last cursor": ("r2/buckets", [page({"buckets": [BUCKET]}, total_count=1, total_pages=2, cursor="c1"),
                                                                     page({"buckets": []}, total_count=1, total_pages=2)],
                                                      "2 pages for 1 rows"),
            "null row count": ("workers/scripts", page([], total_count=None), "unreadable total_count"),
            "null page": ("d1/database", page([], page=None), "unreadable page"),
            "domain next cursor": ("workers/domains", page([], cursor="next"), "cursor it cannot follow"),
            "script next cursor": ("workers/scripts", page([], cursor="next"), "cursor it cannot follow"),
            "d1 stray cursor": ("d1/database", page([], page=1, total_count=0, cursor="next"), "cursor it cannot follow"),
            "queue page size changes": ("queues", [page([{"queue_name": "one", "queue_id": "one"}], page=1, per_page=1, total_pages=2),
                                                   page([{"queue_name": "three", "queue_id": "three"}], page=2, per_page=2, total_pages=2)], "page size"),
            "d1 page size changes": ("d1/database", [page([{"name": "one", "uuid": "one"}], page=1, per_page=1, total_count=3),
                                                     page([{"name": "three", "uuid": "three"}, {"name": "four", "uuid": "four"}], page=2, per_page=2, total_count=3)], "page size"),
            "d1 short middle page": ("d1/database", [page([{"name": "one", "uuid": "one"}], page=1, per_page=2, total_pages=2),
                                                     page([{"name": "three", "uuid": "three"}], page=2, per_page=2, total_pages=2)], "short page says done"),
            "queue rows grow past inferred page size": ("queues", [page([{"queue_name": "one", "queue_id": "one"}], page=1, total_pages=2),
                                                                   page([{"queue_name": "three", "queue_id": "three"}, {"queue_name": "four", "queue_id": "four"}], page=2, total_pages=2)], "more rows than its page size"),
            "queue count changes meaning": ("queues", [page([{"queue_name": "one", "queue_id": "one"}, {"queue_name": "three", "queue_id": "three"}], page=1, count=3, total_count=3),
                                                       page([{"queue_name": "four", "queue_id": "four"}], page=2, count=1, total_count=3)], "counts 1 rows"),
            "d1 one page reported for a lone empty page": ("d1/database", page([], page=1, total_pages=1), "1 pages for 0 rows"),
            "d1 short first page hides the next": ("d1/database", [page([{"name": "other-0", "uuid": "0"}], per_page=2),
                                                                  page([RECOVERY_DB], per_page=2)], "rows on page 2 after ending on page 1"),
            "d1 empty first page hides the next": ("d1/database", [page([]), page([RECOVERY_DB])], "rows on page 2 after ending on page 1"),
            "d1 short middle page hides the next": ("d1/database", [page([{"name": "other-0", "uuid": "0"}, {"name": "other-1", "uuid": "1"}]),
                                                                   page([{"name": "other-2", "uuid": "2"}]), page([RECOVERY_DB])],
                                                    "rows on page 3 after ending on page 2"),
            "queue short first page hides the next": ("queues", [page([{"queue_name": "other-0", "queue_id": "0"}], per_page=2),
                                                                 page([RECOVERY_QUEUE], per_page=2)], "rows on page 2 after ending on page 1"),
            "queue empty first page hides the next": ("queues", [page([]), page([RECOVERY_QUEUE])], "rows on page 2 after ending on page 1"),
            "queue short middle page hides the next": ("queues", [page([{"queue_name": "other-0", "queue_id": "0"}, {"queue_name": "other-1", "queue_id": "1"}]),
                                                                  page([{"queue_name": "other-2", "queue_id": "2"}]), page([RECOVERY_QUEUE])],
                                                       "rows on page 3 after ending on page 2"),
            **{f"{kind} {signal} on the page after an emptied first page": (path, [page([], page=1, per_page=100), probe], message)
               for kind, path in (("d1", "d1/database"), ("queue", "queues"))
               for signal, probe, message in (
                   ("total first disclosed", page([], page=2, per_page=100, total_count=1), "changed its totals"),
                   ("cursor", page([], page=2, per_page=100, cursor="more"), "cursor it cannot follow"),
                   ("wrong page", page([], page=1, per_page=100), "page 1 for page 2"),
                   ("field dropped", page([], per_page=100), "fields between pages"))},
            **{f"queue {name}": ("queues", [page([QUEUE_ROW], page=1, per_page=100, count=1, total_count=1, total_pages=1), past_end], message)
               for name, past_end, message in (
                   ("reset page denied", (403, {"success": False, "errors": [{"code": 10000}], "result": None}), "failed (HTTP 403, code 10000)"),
                   ("reset page malformed", {"success": True, "result": None, "result_info": {"page": 2}}, "unreadable listing"),
                   ("reset page lists a row", page([RECOVERY_QUEUE], page=2, per_page=100, count=1, total_count=0, total_pages=0),
                    "rows on page 2 after ending on page 1"),
                   ("resets one total", page([], page=2, per_page=100, count=0, total_count=0, total_pages=1), "changed its totals"),
                   ("reset echoes the wrong page", page([], page=1, per_page=100, count=0, total_count=0, total_pages=0), "page 1 for page 2"),
                   ("reset changes page size", page([], page=2, per_page=20, count=0, total_count=0, total_pages=0), "changed its totals"))},
            "queue reset without totals to prove": ("queues", [page([QUEUE_ROW], page=1, per_page=100, count=1),
                                                               page([], page=2, per_page=100, count=0, total_count=0, total_pages=0)],
                                                    "fields between pages"),
            "queue reset on a populated page": ("queues", [page([QUEUE_ROW], page=1, per_page=1, count=1, total_count=2, total_pages=2),
                                                           page([RECOVERY_QUEUE], page=2, per_page=1, count=1, total_count=0, total_pages=0)],
                                                "changed its totals"),
            "queue reset after a partial page": ("queues", [page([QUEUE_ROW], page=1, per_page=100, count=1, total_count=2, total_pages=1),
                                                            page([], page=2, per_page=100, count=0, total_count=0, total_pages=0)],
                                                 "total_count says more"),
            "d1 resets its total past the end": ("d1/database", [page([D1_ROW], page=1, per_page=100, count=1, total_count=1),
                                                                 page([], page=2, per_page=100, count=0, total_count=0)], "changed its totals"),
        }
        for (name, (path, reply, message)), kind in itertools.product(cases.items(), (SyntheticAccount, NullDiagnosticsAccount)):
            for args in ((), ("--apply",), ("--only", "ts-kofra-mail-recovery")):
                with self.subTest(name, args=args, account=kind.__name__):
                    account = kind(override={path: reply}, page_size=1)
                    account.teardown("ts-kofra-mail-recovery")
                    rc, out, err = account_run(account, *args, prs={90: "merged"})
                    self.assertEqual(rc, 1)
                    self.assertTrue(err.startswith(f"Sweep stopped before any change: GET {path} "), (name, err))
                    self.assertIn(message, err)
                    self.assertEqual(out, "")
                    self.assertEqual(account.mutations(), [])

    def test_listings_without_optional_totals_complete_by_their_contract(self):
        recovery_db = {"name": "ts-kofra-mail-recovery-db", "uuid": "u-recovery", "created_at": iso(3)}
        recovery_queue = {"queue_name": "ts-kofra-mail-recovery-jobs", "queue_id": QUEUE_ONE, "created_on": iso(3)}
        listings = {
            "d1 ends on an empty page": {"d1/database": [success([recovery_db]),
                                                         success([{"name": "example-directory", "uuid": "u-example"}]),
                                                         success([])]},
            "queues end on their last page": {"queues": [page([recovery_queue], page=1, count=1, total_pages=2),
                                                         page([{"queue_name": "example-jobs", "queue_id": QUEUE_SIX}], page=2, count=1, total_pages=2),
                                                         page([], page=3, count=0, total_pages=2)]},
            "domains without result_info": {"workers/domains": success([])},
        }
        for name, override in listings.items():
            with self.subTest(name):
                account = SyntheticAccount(override=override)
                rc, out, err = account_run(account, "--only", "ts-kofra-mail-recovery")
                self.assertEqual((rc, err), (0, ""))
                self.assertTrue(out.startswith("ts-kofra-mail-recovery: 4 resources (worker 1, queue 1, d1 1, r2 1), keep\n"), out)
        empty = SyntheticAccount(override={"workers/scripts": success([]),
                                           "d1/database": [page([], page=number, count=0, total_count=0) for number in (1, 2)],
                                           "r2/buckets": page({"buckets": []}, total_count=0),
                                           "queues": [page([], page=number, total_count=0, total_pages=0) for number in (1, 2)],
                                           "workers/domains": page([], page=1, total_count=0, total_pages=0)})
        rc, out, err = account_run(empty, "--only", "ts-kofra-mail-recovery")
        self.assertEqual((rc, err), (0, ""))
        self.assertEqual(out, "ts-kofra-mail-recovery: 0 resources (worker 0, queue 0, d1 0, r2 0), keep\n"
                              "No matches returned. Verify teardown separately using the account and each provisioned ID.\n"
                              "summary: 0 test sites, 0 due, 0 resources deleted, 0 failed\n")

    def test_single_and_multiple_queue_pages_with_both_endings(self):
        for size, ending in itertools.product((100, 10), ("totals repeated", "totals zeroed")):
            queues = SyntheticAccount().lists["queues"] + [
                {"queue_name": f"other-{n}", "queue_id": f"{n:032x}"} for n in range(39)]
            pages = -(-len(queues) // size)
            replies = []
            for number in range(1, pages + 1):
                chunk = queues[(number - 1) * size:number * size]
                replies.append(page(chunk, page=number, per_page=size, count=len(chunk),
                                    total_count=len(queues), total_pages=pages))
            total, last = (len(queues), pages) if ending == "totals repeated" else (0, 0)
            replies.append(page([], page=pages + 1, per_page=size, count=0, total_count=total, total_pages=last))
            for args in (("--only", "ts-kofra-mail-recovery"), (), ("--apply",)):
                with self.subTest(size=size, ending=ending, args=args):
                    account = SyntheticAccount(override={"queues": list(replies)})
                    rc, out, err = account_run(account, *args, prs={90: "closed"})
                    self.assertEqual((rc, err), (0, ""))
                    self.assertIn("ts-kofra-mail-recovery: 4 resources (worker 1, queue 1, d1 1, r2 1), keep\n", out)
                    self.assertEqual(len(account.requests("queues")), pages + 1)
                    self.assertEqual(account.mutations(), [("DELETE", f"{S.CF}/accounts/acct/workers/scripts/ts-kofra-mail-pr90-web?force=true")]
                                     if args == ("--apply",) else [])

    def test_complete_listing_reaches_simulated_deletion(self):
        for queue_ending in ("totals repeated", "totals zeroed"):
            with self.subTest(queue_ending=queue_ending):
                account = SyntheticAccount(page_size=1, queue_ending=queue_ending)
                rc, out, err = account_run(account, "--apply", "--only", "ts-kofra-mail-pr90", prs={90: "closed"})
                self.assertEqual((rc, err), (0, ""))
                self.assertEqual(account.mutations(), [("DELETE", f"{S.CF}/accounts/acct/workers/scripts/ts-kofra-mail-pr90-web?force=true")])
                self.assertEqual(out, "ts-kofra-mail-pr90: 1 resources (worker 1, queue 0, d1 0, r2 0), DELETE (PR closed)\n"
                                      "  deleted worker ts-kofra-mail-pr90-web (200)\n"
                                      "summary: 1 test sites, 1 due, 1 resources deleted, 0 failed\n")
                rc, out, err = account_run(account, "--only", "ts-kofra-mail-pr90", prs={90: "closed"})
                self.assertEqual(out, "ts-kofra-mail-pr90: 0 resources (worker 0, queue 0, d1 0, r2 0), keep\n"
                                      "No matches returned. Verify teardown separately using the account and each provisioned ID.\n"
                                      "summary: 0 test sites, 0 due, 0 resources deleted, 0 failed\n")

    def test_missing_resource_selector_cannot_select_an_entire_site(self):
        account = SyntheticAccount()
        with self.assertRaises(SystemExit):
            account_run(account, "--only", "", "--apply", prs={90: "closed"})
        self.assertEqual(account.calls, [])
        for args in ((), ("--apply",)):
            account = SyntheticAccount()
            rc, out, err = account_run(account, "--only", "ts-kofra-mail-pr90-missing", *args, prs={90: "closed"})
            self.assertEqual((rc, out, account.mutations()), (1, "", []))
            self.assertIn("--only", err)
        account = SyntheticAccount()
        rc, out, err = account_run(account, "--only", "ts-kofra-mail-recovery-api")
        self.assertEqual((rc, err, account.mutations()), (0, "", []))
        self.assertIn("ts-kofra-mail-recovery: 4 resources", out)

    def test_invalid_test_queue_identity_stops_inventory(self):
        for change in ({"queue_id": "short"}, {"queue_name": "ts-kofra-mail-recovery-bad/path"}):
            account = SyntheticAccount()
            account.lists["queues"][-1].update(change)
            rc, out, _ = account_run(account, "--apply", prs={90: "closed"})
            self.assertEqual((rc, out, account.mutations()), (1, "", []))

    def test_all_queue_identities_must_match_before_the_first_detachment(self):
        first = dict(RECOVERY_QUEUE, consumers_total_count=1,
                     consumers=[worker_consumer(RECOVERY_QUEUE["queue_name"], "ts-kofra-mail-recovery-api")])
        other = {"queue_id": QUEUE_SIX, "queue_name": "ts-kofra-mail-recovery-other"}
        for change in ({"queue_id": QUEUE_ONE}, {"queue_id": None}, {"queue_id": "short"},
                       {"queue_name": first["queue_name"]}, {"queue_name": None}, {}):
            detail = {k: v for k, v in {**other, **change}.items() if v is not None}
            detail["consumers_total_count"] = 0
            account = SyntheticAccount(override={
                f"queues/{QUEUE_ONE}": [success(first, messages=["notice"]), {"success": True}],
                f"queues/{QUEUE_SIX}": [success(detail), {"success": True}],
                f"queues/{QUEUE_ONE}/consumers/{CONSUMER}": success({}),
            })
            account.lists["queues"] = [RECOVERY_QUEUE, other]
            rc, _, _ = account_run(account, "--only", "ts-kofra-mail-recovery", "--apply", "--idle-hours", "0")
            if change:
                self.assertEqual((rc, account.mutations()), (1, []), change)
            else:
                self.assertEqual(rc, 0)
                self.assertEqual(len(account.mutations()), 6)
                self.assertTrue(account.mutations()[0][1].endswith(f"queues/{QUEUE_ONE}/consumers/{CONSUMER}"))

    def test_unclear_queue_details_block_detachment_and_deletion(self):
        path = f"queues/{QUEUE_ONE}"
        result = dict(RECOVERY_QUEUE, consumers_total_count=0)
        for reply in [raw_reply(404, b'{"errors":[{"code":10000}],"errors":[]}'),
                      raw_reply(200, b'{"success":true,"success":true}'),
                      success(result, messages=[{"code": 10000, "message": "denied"}]),
                      {"success": True, "errors": [{"code": 10000}], "result": result},
                      {"success": True, "result": dict(result, consumers_total_count=False)}]:
            account = SyntheticAccount(override={path: reply})
            rc, _, _ = account_run(account, "--only", "ts-kofra-mail-recovery", "--apply", "--idle-hours", "0")
            self.assertEqual((rc, account.mutations()), (1, []))

    def test_pull_request_state_must_agree_with_merge_fields(self):
        for state, merged_at, expected in [("open", None, "open"), ("closed", None, "closed"),
                                           ("closed", "2026-03-01T10:00:00Z", "merged")]:
            body = {"state": state, "merged_at": merged_at, "merged": merged_at is not None}
            self.assertEqual(S.pr_state("owner/repo", 90, "fixture", http=lambda *args: (200, body)), expected)

        for data in [br'{"state":"open","st\u0061te":"closed"}',
                     b'{"state":"open","merged_at":"2026-03-01T10:00:00Z"}',
                     b'{"state":"open","merged_at":true}',
                     b'{"state":"closed","merged":true,"merged_at":null}']:
            reply = raw_reply(200, data)
            account = SyntheticAccount()
            def lookup(n):
                return S.pr_state("owner/repo", n, "fixture", http=lambda *args: reply)
            rc, out, _ = account_run(account, "--apply", pr_lookup=lookup)
            self.assertEqual((rc, out, account.mutations()), (1, "", []))

    def test_failed_pr_check_stops_before_any_change(self):
        lookups = {
            "denied": (lambda n: S.pr_state("owner/repo", n, "gh", http=lambda m, u, t: (403, {"message": "denied"})),
                       "GitHub PR lookup failed (HTTP 403)"),
            "unreadable state": (lambda n: S.pr_state("owner/repo", n, "gh", http=lambda m, u, t: (200, {"state": None})),
                                 "GitHub PR lookup failed (HTTP 200)"),
            "no credentials": (lambda n: None, "Cannot verify pull request state"),
        }
        for name, (lookup, message) in lookups.items():
            for args in ((), ("--apply",)):
                with self.subTest(name, args=args):
                    account = SyntheticAccount()
                    rc, out, err = account_run(account, *args, pr_lookup=lookup)
                    self.assertEqual(rc, 1)
                    self.assertEqual(err, f"Sweep stopped before any change: {message}\n")
                    self.assertEqual(out, "")
                    self.assertEqual(account.mutations(), [])

class NullDiagnostics(unittest.TestCase):
    """Successful workers/domains and queues listings can send errors and messages as explicit nulls (#100)."""

    def test_empty_listing_completes(self):
        info = {"count": 0, "total_count": 0, "page": 1, "per_page": 100}
        for path in NULLABLE:
            with self.subTest(path=path):
                replies = [page([], **{**info, "page": number}) for number in (1, 2)]
                account = SyntheticAccount(override={path: [with_nulls(reply) for reply in replies]})
                self.assertEqual(S.Cloudflare("tok", "acct", http=account.http).get_all(path), [])

    def test_populated_listing_completes(self):
        for path, size, ending in itertools.product(NULLABLE, (1, 100), ("totals repeated", "totals zeroed")):
            with self.subTest(path=path, size=size, ending=ending):
                account = NullDiagnosticsAccount(page_size=size, queue_ending=ending)
                self.assertEqual(S.Cloudflare("tok", "acct", http=account.http).get_all(path), account.lists[path])

    def test_sweep_plans_and_deletes_the_same_resources(self):
        for args in ((), ("--apply",), ("--only", "ts-kofra-mail-recovery")):
            with self.subTest(args=args):
                listed, nulls = SyntheticAccount(page_size=1), NullDiagnosticsAccount(page_size=1)
                expected = account_run(listed, *args, prs={90: "closed"})
                self.assertEqual(expected[0], 0)
                self.assertEqual(account_run(nulls, *args, prs={90: "closed"}), expected)
                self.assertEqual(nulls.calls, listed.calls)
                self.assertEqual(len(nulls.mutations()), 1 if args == ("--apply",) else 0)

    def test_custom_domain_on_a_test_worker_blocks_every_write(self):
        account = NullDiagnosticsAccount()
        account.lists["workers/domains"].append({"id": "dom2", "service": "ts-kofra-mail-pr90-web", "hostname": "private.example.test"})
        rc, out, err = account_run(account, "--apply", prs={90: "closed"})
        self.assertEqual((rc, out, err), (2, "A test Worker has a custom domain. Sweep stopped before cleanup.\n", ""))
        self.assertEqual(account.mutations(), [])

    def test_only_a_successful_reply_with_both_nulls_is_accepted(self):
        absent = object()
        values = (None, [], absent, "", "null", 0, False, {}, [None], [{"code": 10000, "message": "private-value"}])
        pairs = [(errors, messages) for errors, messages in itertools.product(values, repeat=2)
                 if (errors is None) != (messages is None)]
        for path in NULLABLE:
            valid = with_nulls(page([], total_count=0))
            bad = [(200, {k: v for k, v in {**valid, "errors": errors, "messages": messages}.items() if v is not absent})
                   for errors, messages in pairs]
            bad += [(200, {**valid, "success": value}) for value in (False, None, 1, "true")]
            bad += [(200, {k: v for k, v in valid.items() if k != "success"})]
            bad += [(status, valid) for status in (201, 202, 204, 403, 404, 500)]
            bad += [raw_reply(200, b'{"success":true,"errors":[{"code":10000}],"errors":null,"messages":null,"result":[]}'),
                    (200, None), (200, [])]
            for reply in bad:
                with self.subTest(path=path, reply=reply):
                    account = SyntheticAccount(override={path: reply})
                    rc, out, err = account_run(account, "--apply", prs={90: "closed"})
                    self.assertEqual((rc, out, account.mutations()), (1, "", []))
                    self.assertIn(f"GET {path} failed (HTTP {reply[0]}", err)
                    self.assertNotIn("private-value", err)

    def test_other_listings_still_require_arrays(self):
        for path in set(S.LISTINGS) - set(NULLABLE):
            with self.subTest(path=path):
                rows = {"buckets": []} if path == "r2/buckets" else []
                account = NullDiagnosticsAccount(override={path: with_nulls(page(rows, total_count=0))})
                rc, out, err = account_run(account, "--apply", prs={90: "closed"})
                self.assertEqual((rc, out, account.mutations()), (1, "", []))
                self.assertIn(f"GET {path} failed (HTTP 200)", err)

    def test_queue_details_and_detachment_still_require_arrays(self):
        site, worker = "ts-kofra-mail-recovery", "ts-kofra-mail-recovery-api"
        detail_path, consumer_path = f"queues/{QUEUE_ONE}", f"queues/{QUEUE_ONE}/consumers/{CONSUMER}"
        detail = success(dict(RECOVERY_QUEUE, consumers_total_count=1, consumers=[worker_consumer(RECOVERY_QUEUE["queue_name"], worker)]))
        for path, attempted in ((detail_path, []), (consumer_path, [("DELETE", f"{S.CF}/accounts/acct/{consumer_path}")])):
            with self.subTest(path=path):
                account = NullDiagnosticsAccount(override={detail_path: detail, consumer_path: success({})})
                account.override[path] = [with_nulls(account.override[path][0])]
                rc, out, _ = account_run(account, "--only", site, "--max-hours", "1", "--apply")
                self.assertEqual((rc, account.mutations()), (1, attempted))
                self.assertIn("FAILED to verify and detach", out)

    def test_ownership_identity_and_pull_request_checks_still_stop_every_write(self):
        def queue(**change):
            return lambda account: account.lists["queues"][-1].update(change)
        def lookup_fails(n):
            raise S.SweepError("GitHub PR lookup failed (HTTP 403)")
        foreign = [worker_consumer(RECOVERY_QUEUE["queue_name"], "ts-kofra-mail-pr90-web")]
        def foreign_consumer(account):
            queue(consumers=foreign, consumers_total_count=1)(account)
            account.override[f"queues/{QUEUE_ONE}"] = [success(account.lists["queues"][-1])]
        cases = {
            "queue ID": (queue(queue_id="short"), None, "invalid test queue identity"),
            "queue name": (queue(queue_name="ts-kofra-mail-recovery-bad/path"), None, "invalid test queue identity"),
            "Worker name": (lambda account: account.lists["workers/scripts"].append({"id": "ts-kofra-mail-pr90-web/other"}), None, "invalid test Worker name"),
            "bucket name": (lambda account: account.lists["r2/buckets"].append({"name": "ts-kofra-mail-pr90-files/other"}), None, "invalid test bucket name"),
            "domain without a Worker": (lambda account: account.lists["workers/domains"].append({"id": "dom2", "service": None}), None, "without its name or identifier"),
            "pull request lookup": (lambda account: None, lookup_fails, "GitHub PR lookup failed (HTTP 403)"),
            "pull request state": (lambda account: None, lambda n: None, "Cannot verify pull request state"),
            "another site's Worker consumes the queue": (foreign_consumer, None, "FAILED to verify and detach"),
        }
        for name, (change, lookup, message) in cases.items():
            with self.subTest(name):
                account = NullDiagnosticsAccount()
                change(account)
                args = ("--only", "ts-kofra-mail-recovery", "--max-hours", "1") if "consumes" in name else ()
                rc, out, err = account_run(account, "--apply", *args, prs={90: "closed"}, pr_lookup=lookup)
                self.assertEqual((rc, account.mutations()), (1, []))
                self.assertIn(message, out + err)

class InventoryCheck(unittest.TestCase):
    def test_reports_totals_with_get_requests_only(self):
        account = NullDiagnosticsAccount(page_size=1, queue_ending="totals zeroed")
        rc, out, err = account_run(account, "--inventory-check", pr_lookup=lambda n: self.fail("looked up a pull request"))
        self.assertEqual((rc, err), (0, ""))
        self.assertEqual({method for method, _ in account.calls}, {"GET"})
        self.assertEqual(json.loads(out), {
            "inventory": "complete", "get_requests": 12,
            "listings": {
                "workers/domains": {"requests": 1, "rows": 1, "reported_total": 1, "null_diagnostics": 1},
                "workers/scripts": {"requests": 1, "rows": 4, "reported_total": None, "null_diagnostics": 0},
                "d1/database": {"requests": 4, "rows": 3, "reported_total": 3, "null_diagnostics": 0},
                "r2/buckets": {"requests": 3, "rows": 3, "reported_total": 3, "null_diagnostics": 0},
                "queues": {"requests": 3, "rows": 2, "reported_total": 2, "null_diagnostics": 3}},
            "test_sites": 3, "test_resources": {"worker": 2, "queue": 1, "d1": 2, "r2": 2},
            "test_worker_custom_domains": 0})

    def test_counts_a_test_worker_custom_domain_without_naming_it(self):
        account = NullDiagnosticsAccount()
        account.lists["workers/domains"].append({"id": "dom2", "service": "ts-kofra-mail-pr90-web", "hostname": "private.example.test"})
        rc, out, err = account_run(account, "--inventory-check")
        self.assertEqual((rc, err, account.mutations()), (2, "", []))
        self.assertEqual(json.loads(out)["test_worker_custom_domains"], 1)
        self.assertNotRegex(out, "pr90|dom2|example")

    def test_failed_listing_prints_no_totals(self):
        for path, reply in itertools.product(NAMES, ((403, {"success": False, "errors": [{"code": 10000, "message": "private-value"}]}),
                                                     {"success": True, **NULL_DIAGNOSTICS, "result": None},
                                                     TimeoutError("private-value"), ValueError("private-value"))):
            with self.subTest(path=path, reply=reply):
                account = NullDiagnosticsAccount(override={path: reply})
                rc, out, err = account_run(account, "--inventory-check")
                self.assertEqual((rc, out, account.mutations()), (1, "", []))
                self.assertIn("Sweep stopped before any change", err)
                self.assertNotIn("private-value", err)

    def test_client_refuses_every_write_before_sending_it(self):
        account = SyntheticAccount()
        client = S.InventoryCheck(S.Cloudflare("tok", "acct", http=account.http))
        for write in (lambda: client.delete("workers/scripts/ts-kofra-mail-pr90-web"),
                      *(lambda method=method: client.http(method, f"{S.CF}/accounts/acct/queues", "tok") for method in ("POST", "PUT", "PATCH", "DELETE"))):
            with self.assertRaises(S.SweepError):
                write()
        self.assertEqual(account.calls, [])

    def test_cannot_be_combined_with_apply_or_a_selector(self):
        for extra in (("--apply",), ("--only", "ts-kofra-mail-pr90")):
            account = SyntheticAccount()
            with self.assertRaises(SystemExit):
                account_run(account, "--inventory-check", *extra)
            self.assertEqual(account.calls, [])

class QueueConsumers(unittest.TestCase):
    site = "ts-kofra-mail-recovery"
    worker = site + "-api"
    other = {"queue_id": QUEUE_SIX, "queue_name": site + "-other"}
    second = worker_consumer(other["queue_name"], worker, "d" * 32)
    first_path = f"queues/{QUEUE_ONE}/consumers/{CONSUMER}"
    second_path = f"queues/{QUEUE_SIX}/consumers/{second['consumer_id']}"

    def account(self, *consumers):
        first = dict(worker_consumer(RECOVERY_QUEUE["queue_name"], self.worker), script=self.worker)
        account = SyntheticAccount(override={
            f"queues/{QUEUE_ONE}": [success(dict(RECOVERY_QUEUE, consumers=[first], consumers_total_count=1)), {"success": True}],
            f"queues/{QUEUE_SIX}": [success(dict(self.other, consumers=list(consumers), consumers_total_count=len(consumers))), {"success": True}],
            self.first_path: {"success": True},
            self.second_path: success({}),
        })
        account.lists["queues"] = [RECOVERY_QUEUE, self.other]
        return account

    def sweep(self, account, *args):
        rc, out, err = account_run(account, "--only", self.site, "--max-hours", "1", *args)
        self.assertNotIn("private-value", out + err)
        return rc, [(method, url.split("/accounts/acct/")[1]) for method, url in account.mutations()]

    def test_scoped_cleanup_checks_both_queues_before_detaching(self):
        for aliases in ({}, {"script": self.worker}, {"service": self.worker, "environment": "production"}):
            second = dict(self.second, queue_id=QUEUE_SIX, **aliases)
            account = self.account(second)
            account.lists["queues"][1] = dict(self.other, consumers=[self.second], consumers_total_count=1)
            self.assertEqual(self.sweep(account), (0, []))
            self.assertEqual(self.sweep(account, "--apply"), (0, [("DELETE", path) for path in [
                self.first_path, self.second_path, f"workers/scripts/{self.worker}?force=true",
                f"queues/{QUEUE_ONE}", f"queues/{QUEUE_SIX}", "d1/database/u-recovery", f"r2/buckets/{self.site}-state"]]))

    def test_unsafe_last_consumer_blocks_every_site_write(self):
        base = dict(self.second, script=self.worker)
        cases = [None, [], *({k: v for k, v in base.items() if k != field} for field in self.second)]
        cases.extend(dict(base, **change) for change in [
            {"type": "http_pull"}, {"type": "unknown"}, {"type": None},
            {"script_name": "ts-kofra-mail-pr90-web"}, {"script_name": []}, {"script_name": None},
            {"script": "private-value"}, {"script": None}, {"service": self.worker},
            {"service": "private-value", "environment": "production"}, {"environment": "production"},
            {"service": self.worker, "environment": "preview"},
            {"queue_name": RECOVERY_QUEUE["queue_name"]}, {"queue_name": None}, {"queue_id": QUEUE_ONE},
            {"consumer_id": CONSUMER}, {"consumer_id": "bad/path"}, {"consumer_id": "z" * 32}, {"consumer_id": []},
        ])
        for consumer in cases:
            with self.subTest(consumer=consumer):
                self.assertEqual(self.sweep(self.account(consumer), "--apply"), (1, []))
        for extra in (base, dict(base, consumer_id="e" * 32)):
            self.assertEqual(self.sweep(self.account(base, extra), "--apply"), (1, []))

    def test_listing_cannot_contradict_queue_details(self):
        for change in ({"consumers_total_count": 0}, {"consumers": []},
                       {"consumers": [dict(self.second, type="http_pull")]},
                       {"consumers": [dict(self.second, consumer_id="e" * 32)]}):
            account = self.account(dict(self.second, script=self.worker))
            account.lists["queues"][1] = dict(self.other, **change)
            self.assertEqual(self.sweep(account, "--apply"), (1, []))

    def test_duplicate_queue_name_and_malformed_worker_are_not_site_identities(self):
        account = self.account(self.second)
        account.lists["queues"][1] = dict(self.other, queue_name=RECOVERY_QUEUE["queue_name"])
        account.override[f"queues/{QUEUE_SIX}"] = [success(dict(account.lists["queues"][1], consumers_total_count=0))]
        self.assertEqual(self.sweep(account, "--apply"), (1, []))

        account = self.account(self.second)
        account.lists["workers/scripts"].append({"id": self.worker + "/invalid"})
        self.assertEqual(self.sweep(account, "--apply"), (1, []))

    def test_failed_detachment_stops_before_other_deletes(self):
        for reply in [(403, {"success": False}), (404, {}), (200, {"success": False}),
                      success({}, errors=[{"code": 10000}]), success(False), TimeoutError("private-value")]:
            for paths in ([self.first_path], [self.first_path, self.second_path]):
                account = self.account(self.second)
                account.override[paths[-1]] = [reply]
                self.assertEqual(self.sweep(account, "--apply"), (1, [("DELETE", p) for p in paths]))

class ResourceDeletion(unittest.TestCase):
    site = "ts-kofra-mail-recovery"
    paths = {"worker": f"workers/scripts/{site}-api", "d1": "d1/database/u-recovery", "queue": f"queues/{QUEUE_ONE}"}

    def check_reply(self, kind, reply, confirmed=False):
        detail = success(dict(RECOVERY_QUEUE, consumers_total_count=0))
        account = SyntheticAccount(override={self.paths["queue"]: [detail, {"success": True}]})
        account.override[self.paths[kind]] = [detail, reply] if kind == "queue" else [reply]
        rc, out, err = account_run(account, "--only", self.site, "--max-hours", "1", "--apply")
        self.assertNotIn("private-value", out + err)
        self.assertEqual(rc, 0 if confirmed else 1)
        self.assertIn("4 resources deleted, 0 failed" if confirmed else "3 resources deleted, 1 failed", out)
        self.assertEqual(f"deleted {kind} " in out, confirmed)
        if not confirmed:
            self.assertIn(f"FAILED {kind} ", out)
            if reply[0] == 404:
                self.assertIn("deletion unconfirmed", out)

    def test_refused_or_unclear_delete_never_counts_as_deleted(self):
        error = {"code": 10000, "message": "private-value"}
        for kind in self.paths:
            valid = {"success": True} if kind == "queue" else success(None)
            for reply in [
                (200, dict(valid, success=False)), (200, dict(valid, errors=None)), (200, {**valid, **NULL_DIAGNOSTICS}),
                (200, dict(valid, success=False, errors=[error])), (200, dict(valid, errors=[error])),
                (200, dict(valid, success=1)), (200, dict(valid, messages=[42])),
                (200, dict(valid, result={"deleted": False})), (200, {}), (200, None),
                (202, valid), (204, valid), (403, valid), (404, valid), (503, valid),
                raw_reply(204, b""), raw_reply(404, b'{"success":false}'),
                raw_reply(200, b"private-value"), raw_reply(200, b"null"), raw_reply(200, b" "),
                raw_reply(200, br'{"success":true,"errors":[{}],"erro\u0072s":[],"messages":[],"result":null}'),
            ]:
                with self.subTest(kind=kind, reply=reply):
                    self.check_reply(kind, reply)

    def test_delete_requires_endpoint_specific_success(self):
        for kind in ("worker", "d1"):
            self.check_reply(kind, (200, success(None)), confirmed=True)
            self.check_reply(kind, (200, {"success": True, "result": None}))
            self.check_reply(kind, (200, success({})))
        no_result = {"success": True, "errors": [], "messages": []}
        self.check_reply("worker", (200, no_result), confirmed=True)
        self.check_reply("d1", (200, no_result))
        self.check_reply("queue", (200, {"success": True}), confirmed=True)
        self.check_reply("queue", (200, success({}, messages=["notice"])), confirmed=True)
        self.check_reply("queue", (200, success(None)))
        for kind in self.paths:
            self.check_reply(kind, raw_reply(200, b""), confirmed=kind == "worker")

class BucketDeletion(unittest.TestCase):
    path = "r2/buckets/ts-kofra-mail-pr5-files"
    url = f"{S.CF}/accounts/acct/{path}"

    def sweep(self, reply, *, apply=True):
        account = SyntheticAccount(override={self.path: reply})
        account.lists["r2/buckets"].extend([
            {"name": "ts-kofra-mail-pr5-files", "creation_date": iso(80)},
            {"name": "ts-kofra-mail-pr50-files", "creation_date": iso(80)},
            {"name": "ts-kofra-mailbox-pr5-files", "creation_date": iso(80)},
        ])
        args = ["--apply"] if apply else []
        rc, out, err = account_run(account, "--only", "ts-kofra-mail-pr5", *args)
        self.assertEqual(account.mutations(), [("DELETE", self.url)] if apply else [])
        self.assertNotRegex(out + err, "secret-value|pending|expir|rule accepted")
        return rc, out + err

    def test_invalid_bucket_path_stops_before_writes(self):
        account = SyntheticAccount()
        account.lists["r2/buckets"].append({"name": "ts-kofra-mail-pr5-files/other", "creation_date": iso(80)})
        rc, out, err = account_run(account, "--only", "ts-kofra-mail-pr5", "--apply")
        self.assertEqual((rc, out, account.mutations()), (1, "", []))

    def test_nonempty_bucket_stays_unresolved_without_a_lifecycle_write(self):
        reply = (409, {"success": False, "errors": [{"code": 10008, "message": "Bucket not empty"}],
                       "messages": [], "result": None})
        rc, out = self.sweep(reply, apply=False)
        self.assertEqual(rc, 0)
        self.assertIn("would delete r2", out)
        rc, out = self.sweep(reply)
        self.assertEqual(rc, 1)
        self.assertIn("FAILED r2 ts-kofra-mail-pr5-files (409)", out)
        self.assertIn("0 resources deleted, 1 failed", out)

    def test_failed_or_unclear_delete_never_writes_rules(self):
        valid = success({})
        denied = {"success": False, "errors": [{"code": 10000, "message": "secret-value"}], "messages": [], "result": None}
        nonempty = {"code": 10008, "message": "Bucket not empty"}
        for status, body in [
            (403, denied), (404, denied), (409, denied), (500, denied), (200, denied),
            (202, valid), (204, valid), (409, valid), (200, None), (200, {}),
            *((200, {k: v for k, v in valid.items() if k != missing}) for missing in valid),
            (200, dict(valid, success=False)), (200, dict(valid, success=1)),
            (200, dict(valid, errors=denied["errors"])), (200, dict(valid, errors=None)),
            (200, dict(valid, messages=[nonempty])), (200, dict(valid, messages=["notice", nonempty])),
            (200, dict(valid, messages=[42])), (200, dict(valid, messages="notice")),
            (200, dict(valid, result=None)), (200, dict(valid, result=False)),
            (200, dict(valid, result={"deleted": False})),
        ]:
            with self.subTest(status=status, body=body):
                rc, out = self.sweep((status, body))
                self.assertEqual(rc, 1)
                self.assertNotIn("deleted r2", out)
                self.assertIn("0 resources deleted, 1 failed", out)

    def test_ambiguous_raw_delete_replies(self):
        for status, data in [
            (409, b'{"success":false,"errors":[{"code":10000}],"errors":[{"code":10008}]}'),
            (409, b'{"success":false,"errors":[{"code":10008}],"messages":[42]}'),
            (200, br'{"success":true,"result":{},"messages":[],"errors":[{"code":10000}],"erro\u0072s":[]}'),
            (200, b'{"success":true,"result":{"deleted":false,"deleted":true}}'),
            (204, b''), (204, b'{}'), (200, b'secret-value'),
        ]:
            with self.subTest(status=status, data=data):
                rc, out = self.sweep(raw_reply(status, data))
                self.assertEqual(rc, 1)
                self.assertIn("0 resources deleted, 1 failed", out)

    def test_transport_failure_is_redacted_and_unresolved(self):
        rc, out = self.sweep(TimeoutError("secret-value"))
        self.assertEqual(rc, 1)
        self.assertIn("FAILED r2", out)
        self.assertNotIn("before any change", out)

    def test_scoped_successful_delete(self):
        for data in [b'{"success":true,"errors":[],"messages":[],"result":{}}',
                     b'{"success":true,"errors":[],"messages":["notice"],"result":{}}']:
            rc, out = self.sweep(raw_reply(200, data))
            self.assertEqual(rc, 0)
            self.assertIn("1 resources deleted, 0 failed", out)

if __name__ == "__main__":
    unittest.main()
