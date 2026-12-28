# Content origin: formatted bodies, attachments and remote images

It pairs with the [Mail API contract](../contracts/mail-api/README.md) (`getBodyUrl`, `getAttachmentUrl`).

**Goal.** Message HTML, inline images, remote images and attachment bytes never run or render on the mail app's origin. A message cannot read the app's cookies, its DOM, other messages or the user's IP address.

## 1. Layout

| Host | Serves | Cookies |
|---|---|---|
| `mail.<suite-domain>` | the app and `/api/v1` | the app session only |
| `content.<content-domain>` | sanitised bodies, inline (`cid:`) images, attachment downloads, and the remote-image proxy | **none, ever** |

**The content domain** is a dedicated registrable domain. It is neither the suite domain nor any storage or account domain, so it is cross-site to the app. It hosts nothing else: no other Workers, no sign-in and no email. It sends `Strict-Transport-Security: max-age=31536000; includeSubDomains`.

**The `mail-content` Worker** holds the URL-signing keys and nothing that can change mail:

- One read-only object-store credential pair, with one grant per authorised workspace mail bucket (`mail-<workspace_id>`). It derives the bucket from the verified `ws` claim, never from other input, and reads only the `raw/` or `att/` keys that the mailbox Durable Object returned. Checking the grants is an operator acceptance step at deploy. Separate credentials per workspace are not implemented.
- Two service bindings: `MAIL_LOOKUP` to the backend's read-only `ContentLookup` entrypoint, and `ACCOUNT_EPOCH`, which exposes only the credential epoch. No D1, Durable Object, queue, KV or R2 binding, and no VPC, Tunnel or other binding into a private network.

**The app** reads the content origin from trusted server configuration and checks it with `separateContentOrigin` (`apps/web/src/lib/content-origin.ts`). It sends `frame-src` for that origin only, and embeds a body only as:

```html
<iframe src="…signed body URL…" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"></iframe>
```

The iframe has no `allow-scripts`, `allow-same-origin`, `allow-top-navigation` or `allow-forms`. Never use a `srcdoc` iframe: it would inherit the app's origin and CSP.

## 2. Signed URLs

### 2.1 Format

```
https://content.<content-domain>/v1/<purpose>/<kid>.<payload>.<mac>
```

- `purpose` is `body`, `cid`, `att` or `img`. File links do not use signed content URLs. They use opaque random tokens on a separate link host, checked live by the mailbox on every request ([outbound plan](m3-outbound-plan.md), M3-13).
- `payload` is unpadded base64url of compact JSON claims: the workspace, mailbox and message ids, the part index for `cid` and `att`, `ri` (remote images allowed) for `body`, the exact image URL for `img`, `sub` (the mailbox owner's account user id at mint time), `ep` (that user's credential epoch at mint time), `iat` and `exp`.
- `mac` is HMAC-SHA-256 under key `kid` over `"kofra-mail-content/v1\n" + purpose + "\n" + payload`. The purpose is inside the MAC, so a token for one purpose is refused on another path.
- **No encryption.** Claims are opaque ids, the URL is visible only to the signed-in user's page, and both origins send `Referrer-Policy: no-referrer`. The claims carry no session secret, no address and no content.

### 2.2 Minting

- **Bodies and attachments.** `mail-web` authenticates the session, resolves its mailbox, and calls `mintForWeb` on `mail-content` over a service binding that the internet cannot reach. Only `mail-content` holds the keys. `mail-web` sets `ws`, `mb` and `sub` from the session, never from request input.
- **`cid` and `img` URLs** are minted by `mail-content` while it sanitises a body it already authorised. They copy that body token's ids, `sub`, `ep` and `exp`, so a body's images expire with the body.
- **Lifetime.** `exp - iat` is at most `contentUrlSeconds`. The verifier rejects any longer span, so a minting bug cannot issue long-lived URLs.

### 2.3 Verification, in order

Every step must pass. Any failure answers 404 with an empty body, and the reason is never shown.

1. **Format.** Exactly three parts, a known `kid`, `v = 1`, a bounded payload, and the token's purpose equal to the path segment.
2. **MAC.** `crypto.subtle.verify`, never a string comparison.
3. **Time.** `iat - 30 s ≤ now < exp`, `iat < exp`, and `exp - iat ≤ contentUrlSeconds`.
4. **For `body`, `cid` and `att`, still authorised.** The account service confirms that `sub`'s credential epoch is still `ep` (cached for at most 60 seconds), and a directory point lookup confirms that `sub` still owns mailbox `mb`.
5. **For `body`, `cid` and `att`, the message still exists.** The mailbox Durable Object, addressed only from the token's claims, returns the raw key, attachment keys and verdict. A deleted or expired message answers 404.

`img` tokens skip steps 4 and 5. They carry no mailbox data and only let the holder fetch one public URL through the proxy until `exp`.

### 2.4 Keys and rotation

`CONTENT_URL_KEYS` is a Worker secret of `mail-content`: `{ "current": "<kid>", "keys": { "<kid>": "<32 random bytes, base64>" } }`. Generate keys with `openssl rand` and pipe them to `wrangler secret put` on stdin. Never print, log or commit them. A `kid` is a short, non-secret label such as `k3`.

To rotate:

1. Add the new key.
2. Deploy.
3. Switch `current` to it.
4. Wait at least 5 minutes plus 30 seconds of skew, counted from when every request is served by a version that has the new `current`.
5. Remove the old key.

For an emergency revocation, such as a leaked current key, make one secret update that leaves only a new key as `current`, and deploy it to all traffic at once. Every outstanding URL then fails at step 1.

### 2.5 Revocation summary

"Dead" means the verifier refuses the URL. Every response is `no-store` (section 3.1), so the browser keeps no copy it could show without asking the verifier again.

| Event | `body`, `cid`, `att` | `img` |
|---|---|---|
| Time passes | Dead after at most 5 minutes | Dead at the body token's `exp`, at most 5 minutes |
| Password change or reset, factor change, "sign out everywhere" (the credential epoch rises) | Dead within 60 s (step 4) | Lives until its `exp` |
| Message deleted, expired or purged | Dead at once (step 5) | Lives until its `exp` |
| Mailbox given to another member | Dead at once (step 4) | Lives until its `exp` |
| Key removed | Dead at once (step 1) | Dead at once (step 1) |
| Ordinary sign-out of one session | URLs already minted live out their 5 minutes, only in that session's closed page | The same |

## 3. Responses

Raw MIME is read and parsed under a per-isolate memory budget, and `cid` and `att` requests for one message share one read and parse (`mime-budget.ts`, `mime-flight.ts`). A request that cannot be admitted answers 503 with `Retry-After`.

### 3.1 Headers on every response

```
Content-Security-Policy: default-src 'none'; img-src https://content.<content-domain> data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors https://mail.<suite-domain>; sandbox allow-popups allow-popups-to-escape-sandbox
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
X-DNS-Prefetch-Control: off
Cache-Control: private, no-store
```

- The CSP `sandbox` directive gives the document an opaque origin even when the URL is opened in a top-level tab. So `img-src` names the content host and never relies on `'self'`.
- There is no `script-src`, so `default-src 'none'` forbids scripts even if the sanitiser misses one.
- `frame-ancestors` stops other sites from framing a leaked URL.
- `no-store` applies to every response, `cid` and proxied images included. A cached copy could otherwise be reused after its token expired or was revoked.

### 3.2 `body`

- The raw MIME's SHA-256 must match its content-addressed key before it is parsed.
- A plain-text-only message renders as escaped text in `<pre>`. An expanded HTML body over 8 MiB falls back to escaped text or a neutral notice.
- With `ri` false, remote images become an empty placeholder and no URL is emitted, so nothing is fetched. With `ri` true, each remote image becomes an `img` URL, at most 100 per body.
- The backend stores whether a body has any (`Message.remoteImages`) by reading it with this Worker's own element and CSS lists. If a change here lets more CSS load a remote image, messages already stored need checking again, as `backgroundsRead` did for backgrounds.
- **Phishing.** For a message whose verdict is `phishing`, `ri` is ignored and every link loses its `href`, keeping its text. The app says the images stay blocked and offers no "Show images".

### 3.3 `cid`

Only PNG, JPEG, GIF or WebP whose magic bytes match the type, served `inline`. Anything else answers 404.

### 3.4 `att`

- Always `Content-Type: application/octet-stream` and `Content-Disposition: attachment`. An attachment is never rendered.
- The file name has control characters, `/` and `\` removed. The ASCII `filename` fallback replaces `"`, `\`, `;` and non-ASCII characters with `_`, so a name from the message cannot add or end a parameter. `filename*` carries the full name, percent-encoded.

## 4. Sanitiser

An allowlist sanitiser on the Workers `HTMLRewriter`, with no DOM. Anything not listed is removed. The element, attribute, URL and CSS lists are in `elements.ts`, `sanitise.ts`, `urls.ts` and `css.ts` in `workers/mail-content/src`, and the vector corpus (`workers/mail-content/test/corpus/vectors.json`, run by `sanitise.test.ts`) holds them. Three rules are easy to break:

- **Raw-text elements are never unwrapped.** `HTMLRewriter` passes the contents of raw-text and RCDATA elements through as unescaped text, so unwrapping one would turn its text into live markup that the attribute and URL rules never saw. Every such element is removed with its content, except `style`, whose text is sanitised as CSS.
- **Warnings live outside the iframe.** The app draws the phishing and suspicious-sender warnings above the iframe, never inside the content document. Message CSS cannot paint outside its iframe, so no `position`, `z-index`, `transform` or negative margin can hide them. That holds only while every attribute and style on the lists draws inside its own element. Check a new one in each browser before adding it.
- **A cached body holds no tokens.** Any output cache stores token-free output, with `cid` and image references as placeholders, keyed by `(raw digest, ri, verdict, sanitizer version)`. Each authorised response mints its own URLs into it, so a cached body never carries another mailbox's or another request's tokens.

## 5. Remote-image proxy (`img`)

The proxy loads remote images only after the user chooses "Show images" for that message. It hides the reader's IP address, cookies and referrer, and refuses anything that is not a validly signed `img` token.

1. **Methods.** `GET` only.
2. **URL.** `http:` or `https:` on ports 80 and 443, no user information, a DNS host name (never an IP literal), and none of the refused names: `localhost`, `*.localhost`, `*.local`, `*.internal`, `*.arpa`, and our own suite, content, storage, account and `workers.dev` domains, all as configuration. This stops the proxy from reaching our own services or itself. A name that resolves to a private address reaches nothing, because Workers `fetch` has no route into private networks and `mail-content` has no private binding.
3. **The fetch.** Manual redirects, each `Location` checked again under rule 2, at most `remoteImageRedirects` hops, with a total timeout. The only request headers are a fixed `Accept` and a fixed generic `User-Agent`. No cookies, `Referer`, `X-Forwarded-For` or client hints.
4. **The response.** Status 200 only, an allowed raster image type whose first bytes match it, and **never SVG**. The body is read whole, up to `remoteImageBytes`, before the response starts, so an image that turns out larger or slower still answers an empty 404. Outgoing headers are rebuilt from scratch with the section 3.1 headers. No upstream header passes through.
5. **Failures** answer 404 with an empty body.
6. **No fetch cache** in version 1. Every image request fetches upstream after verification.
7. **Logging.** Request access summaries never log the token or the remote URL. They record only the purpose, status, byte count, and the first 8 characters of `SHA-256(token)`. Failed attachment stream pipes log a separate error event with `code` set to `mail_attachment_pipe_failed` and `error` set to the error name or `'unknown'`. The failure event omits the token, remote URL, object key, and error message. Client cancellation can produce the same `mail_attachment_pipe_failed` event as an upstream failure, so this event is not suitable for direct paging. `workers/mail-content/wrangler.jsonc` sets `observability.logs.enabled` to `false`, so Worker logs are not retained by default. A stored message that the viewer refuses to parse in bounded memory logs the fixed code `mail_view_refused` with a fixed reason (`RefusalReason` in `workers/mail-backend/src/bounded-mime.ts`), answers an empty 404, and raises one `mail:view_refused` alert per message and reason through `MAIL_LOOKUP.reportViewRefusal`. Workers invocation logs are off for `mail-content`. Any log export is an operator acceptance step that verifies request URLs are redacted.

Proxying still tells a sender that someone opened the message, and when. That is why images stay blocked until the user asks, and the UI says so next to "Show images".

## 6. Tests and operator steps

Tests run in local workerd and Playwright, with no live domain. Choosing and attaching the content domain is an operator step after review, and no test creates a domain, DNS record, certificate or secret.
