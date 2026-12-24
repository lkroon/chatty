# Deployment

Operator-facing runbook for getting Chatty onto a cluster and keeping
it there. For the one-time steps required before the *first* deploy (hostname,
DNS, TLS decision, platform prerequisites), see
[`pre-deploy-checklist.md`](pre-deploy-checklist.md) first — several of the
procedures below assume that checklist is already done.

## Secret creation runbook

The app's secrets are **not** templated into the Helm chart. The main Secret
is named `chatty-auth` and is consumed by the Deployment via
`envFrom.secretRef`. The embedding provider key uses the separate, dedicated
`chatty-embeddings` Secret described below. Argo CD does not manage either
Secret, which is deliberate — see
[Argo CD self-heal](#argo-cd-self-heal-and-manual-changes) below.

Create it with:

```sh
kubectl -n chatty create secret generic chatty-auth --from-env-file=.env
```

The `.env` file for this command must contain **exactly** these five keys —
six when `app.searchProvider=brave` (the chart's default; see
[Web search (Wave 1.5)](#web-search-wave-15) below) — and nothing else, except
for the temporary OpenCode migration exception below:

```
OPENROUTER_API_KEY=...
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_TOKEN_ENCRYPTION_KEY=...   # see Google briefing setup (P5) below for how to generate this
SESSION_SECRET=...
BRAVE_SEARCH_API_KEY=...   # required: chart defaults to web search on, via brave
```

**Existing OpenCode installations:** provision a **distinct, valid OpenRouter
credential** under `OPENROUTER_API_KEY` **before** syncing this release; do not
reuse the OpenCode key value. The Deployment references the new key as
non-optional and the API refuses to initialize without it or without at least
one available model. If rollback must remain available during the transition,
retain both keys with their own values and follow the full-stack rollback
procedure below. During this temporary window, `OPENCODE_API_KEY` is an explicit
exception to the exact-key rule; see provider migration below for rollback and
Secret-refresh for safe script reruns, manual rotation, and later removal.

**Do not point this command at the repo-root dev `.env`.** That file (copied
from `.env.example`) carries several more variables — `APP_ORIGIN`,
`ALLOWED_EMAILS`, `DATABASE_URL`, `DAILY_MESSAGE_LIMIT`, `COOKIE_SECURE`,
`OPENROUTER_BASE_URL`, `OPENROUTER_MODELS`, `WEB_SEARCH_ENABLED`,
`SEARCH_PROVIDER`, `SEARXNG_BASE_URL` — that are chart
**values**, not secret keys. Those are set via
`charts/chatty/values.yaml` (or a `--set`/values override at install
time), not via this Secret. `DATABASE_URL` in particular is never part of
`chatty-auth` — it comes from the chart-managed `db-credentials`
Secret instead.

Keep a separate, minimal `.env` (e.g. `.env.secret`, untracked, never
committed) with just the keys above, plus `OPENCODE_API_KEY` only during the
migration window, for this command, distinct from the dev `.env` you use for
`npm run dev`.

### Web search (Wave 1.5)

The chat model can call two tools, `web_search` and `web_fetch`, gated by
`app.webSearchEnabled` (chart) / `WEB_SEARCH_ENABLED` (local dev). The search
backend is `app.searchProvider`, one of:

- `brave` — the chart default, and web search is on by default. Hosted, no
  cluster workload to run, but the key is then mandatory: a missing
  `BRAVE_SEARCH_API_KEY` in `chatty-auth` (above) fails the pod at boot.
- `searxng` — no API key, but needs a SearXNG instance reachable at
  `app.searxngBaseUrl` **with JSON output enabled** (`formats: [html,
  json]` in its `settings.yml` — a stock SearXNG only serves HTML and every
  search 403s without this). Local dev's `docker-compose.dev.yml` runs one
  pre-configured this way; running SearXNG in the cluster is not something
  this chart sets up — bring your own if you want `searxng` there instead of
  `brave`.

An unknown `SEARCH_PROVIDER`/`app.searchProvider` value fails the pod at
boot, not at the first search.

If the namespace doesn't exist yet:

```sh
kubectl create namespace chatty
```

## Embedding configuration and manual backfill

Semantic search uses non-secret `embeddings.baseUrl`, `embeddings.model`, and
`embeddings.dimensions`. Dimensions are **fixed at 1536** to match
`message_embeddings.embedding vector(1536)`; changes require separately approved
migration and backfill.

The out-of-band `chatty-embeddings` Secret contains only `EMBEDDING_API_KEY`;
its value must never enter chart values, Git, docs, or shell arguments. The API
references it optionally, so chat boots without it while embedding writes skip
and search reports unavailable. Backfill requires it (`optional: false`), so
Kubernetes refuses to start that pod until the Secret and key exist.

### Create or rotate the dedicated Secret

Use a permissions-restricted env file, not `--from-literal`, a key pasted into
shell arguments, or the repository's development `.env`:

```sh
install -m 600 /dev/null "$HOME/.chatty-embeddings.env"
${EDITOR:-vi} "$HOME/.chatty-embeddings.env"
chmod 600 "$HOME/.chatty-embeddings.env"
```

In the editor, add **only** `EMBEDDING_API_KEY` and its value—no provider
settings, `DATABASE_URL`, or other keys. Keep the file out of Git and do not
print it. These checks verify permissions and key name without displaying the
value:

```sh
test "$(stat -c '%a' "$HOME/.chatty-embeddings.env")" = 600
test "$(cut -d= -f1 "$HOME/.chatty-embeddings.env")" = EMBEDDING_API_KEY
```

Create or rotate the Secret with the same restricted file. For rotation, first
stop any active manual Job using the approved stop procedure below:

```sh
kubectl -n chatty create secret generic chatty-embeddings \
  --from-env-file="$HOME/.chatty-embeddings.env" \
  --dry-run=client -o yaml | kubectl -n chatty apply -f -
```

After rotation, restart the API and wait for the rollout:

```sh
kubectl -n chatty rollout restart deployment/chatty
kubectl -n chatty rollout status deployment/chatty --timeout=300s
```

Running Jobs do not refresh their environment. After verification, remove the
local env file per operator policy; later backfills require the approval gate below.

### Verify configuration without revealing secret values

Render both workloads to inspect non-secret settings and Secret references,
not Secret data:

```sh
helm template chatty charts/chatty --namespace chatty \
  --show-only templates/deployment.yaml \
  --show-only templates/embedding-backfill-cronjob.yaml
```

Confirm the API's three non-secret values and optional key reference. Confirm
the CronJob is suspended, has `backoffLimit: 0`, runs
`node dist/db/backfill-embeddings.js`, and requires the same key.

On the cluster, list **key names only**, never Secret data:

```sh
kubectl -n chatty get secret chatty-embeddings \
  -o go-template='{{range $key, $value := .data}}{{$key}}{{"\n"}}{{end}}'
```

The only output must be `EMBEDDING_API_KEY`. Never use Secret YAML/JSON, `env`,
`printenv`, or shell xtrace. Check references without reading the key:

```sh
kubectl -n chatty get deployment chatty \
  -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="EMBEDDING_API_KEY")].valueFrom.secretKeyRef.optional}{"\n"}'
kubectl -n chatty get cronjob chatty-embedding-backfill \
  -o jsonpath='{.spec.suspend}{"\n"}{.spec.jobTemplate.spec.backoffLimit}{"\n"}{.spec.jobTemplate.spec.template.spec.containers[0].env[?(@.name=="EMBEDDING_API_KEY")].valueFrom.secretKeyRef.optional}{"\n"}'
```

Expected output: API `true`; CronJob `true`, `0`, `false`.

### Preflight, caps, and approval

Every initiation, continuation, and zero-work rerun requires fresh **explicit
operator approval** for its image, caps, provider budget, and reason; absent or
stale approval means stop.

1. Repeat the value-free checks; confirm the suspended CronJob and an approved
   image containing `dist/db/backfill-embeddings.js` with enforcement of all
   three caps (the chart only passes them through).
2. Estimate work and cost with this read-only query:

   ```sh
   kubectl -n chatty exec -i statefulset/postgres -- \
     sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' <<'SQL'
   SELECT count(*) AS pending_messages
   FROM messages m
   WHERE m.content <> ''
     AND NOT EXISTS (
       SELECT 1 FROM message_embeddings me WHERE me.message_id = m.id
     );
   SQL
   ```

3. Select a known historical semantic-search query and record its expected
   conversation/message; keep private text out of tickets, logs, and Git.
4. Compare pending work, provider quota/pricing, latency, and deadline with
   these caps. **Preflight must guide overrides before initiation.** Use a
   reviewed values change and normal sync, then render/verify; never hand-edit
   the CronJob.

| Chart value | Environment variable | Conservative default | Purpose |
| --- | --- | ---: | --- |
| `embeddings.backfill.maxMessages` | `EMBEDDING_BACKFILL_MAX_MESSAGES` | `64` | Maximum messages selected by one manual run. |
| `embeddings.backfill.maxRequests` | `EMBEDDING_BACKFILL_MAX_REQUESTS` | `1` | Maximum embedding-provider requests in one manual run. |
| `embeddings.backfill.requestIntervalMs` | `EMBEDDING_BACKFILL_REQUEST_INTERVAL_MS` | `1000` | Delay between requests when an approved override permits more than one. |
| `embeddings.backfill.activeDeadlineSeconds` | Job field | `300` | Hard run deadline; not a provider-cost cap. |

Defaults are a conservative **single-request canary, not a full backfill**.
The interval spaces requests but does not cap their number or cost. Resources
are requests `50m`/`128Mi` and limits `250m`/`256Mi`.

### Manually initiate and monitor

After preflight and approval, create one uniquely named Job:

```sh
kubectl -n chatty create job chatty-embedding-backfill-manual-001 \
  --from=cronjob/chatty-embedding-backfill
```

Monitor status and logs in separate terminals:

```sh
kubectl -n chatty get job chatty-embedding-backfill-manual-001 -w
kubectl -n chatty logs job/chatty-embedding-backfill-manual-001 -f
```

Keep the CronJob suspended and its schedule unchanged; run only one manual Job.
`backoffLimit: 0` and `restartPolicy: Never` prevent automatic retries. A
dedicated Postgres session advisory lock independently rejects overlap;
`concurrencyPolicy` alone cannot protect manual Jobs. A rejected runner exits
nonzero without changing the other runner's status; this does not relax the
one-Job rule.

### Failed runs, continuation, stop, and rollback

Cap exhaustion throws `BackfillError`, marks `embedding_backfill_state` as
`failed`, and exits nonzero: the Job is **failed**, even after earlier inserts.
Additional pending work requires a new preflight, reviewed cap override, fresh
explicit approval, and new uniquely named Job; never retry automatically or
reuse approval.

To stop an active run, obtain incident/operator approval, delete only that Job,
and confirm its pods are gone:

```sh
kubectl -n chatty delete job chatty-embedding-backfill-manual-001
kubectl -n chatty get pods -l app=chatty-embedding-backfill
```

Leave the CronJob suspended. Restore previous reviewed values/caps through the
normal sync, then verify the render; rotate a compromised key with the
restricted-file procedure and restart the API. Inserts use `ON CONFLICT DO NOTHING`; stopping
or rolling back does not delete them. Wrong model or non-1536 data needs
separate approved remediation, not another run.

### Post-checks and zero-work verification

1. Inspect the approved Job without dumping its environment:

   ```sh
   kubectl -n chatty get job chatty-embedding-backfill-manual-001 \
     -o jsonpath='{.status.succeeded}{"\n"}'
   ```

   `1` is expected only for success. A cap-exhausted canary is a failed Job
   with state `failed`, never completed. Failed/deadline-exceeded Jobs require
   preflight and fresh approval, not automatic retries.
2. Run these read-only checks:

   ```sh
   kubectl -n chatty exec -i statefulset/postgres -- \
     sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' <<'SQL'
   SELECT status, updated_at FROM embedding_backfill_state WHERE id = 1;

   SELECT count(*) AS pending_messages
   FROM messages m
   WHERE m.content <> ''
     AND NOT EXISTS (
       SELECT 1 FROM message_embeddings me WHERE me.message_id = m.id
     );

   SELECT model, vector_dims(embedding) AS dimensions, count(*)
   FROM message_embeddings
   GROUP BY model, vector_dims(embedding)
   ORDER BY model, dimensions;
   SQL
   ```

   A successful full run has state `completed` and zero pending rows **at that
   point**, with the approved model and 1536 dimensions. SQL `pending_messages`
   counts all unembedded messages, including unattempted work; log `failed`
   counts only still-pending messages in the attempted batch. Message-cap
   exhaustion can therefore log `failed: 0` with other messages still pending.
3. `completed` records a point-in-time final-delta result, not a permanent
   guarantee against future or late-committing writes. New writes are handled
   best-effort, and later gaps may require another approved run.
4. After a successful `completed` run, run the **known historical query** from
   preflight in the authenticated web UI; confirm the expected
   conversation/message and snippet. Search is unavailable unless state is `completed` and its metadata matches the configured model and dimensions.
5. A **zero-work verification rerun** requires quiescent writes, a fresh
   preflight showing zero pending, and fresh explicit approval. Immediately
   create a new uniquely named Job. Expect
   `backfill complete: 0 inserted, <existing> skipped, 0 failed`, no
   `backfill progress` lines and no provider request, and zero pending
   afterward. Pending work instead requires the continuation
   process above, not a zero-work check.

## Google Cloud console steps

Chatty reuses the **existing** Google OAuth client from a sibling
project — there is no new OAuth client, no new consent screen, no new domain
verification. The only console change is adding a second redirect URI:

1. Google Cloud console → **APIs & Services → Credentials**.
2. Open the existing OAuth 2.0 Client ID (the one already used by the sibling
   project).
3. Under **Authorized redirect URIs**, add:
   ```
   https://<CHAT_HOSTNAME>/auth/google/callback
   ```
   where `<CHAT_HOSTNAME>` is the real hostname chosen in the
   [pre-deploy checklist](pre-deploy-checklist.md) (e.g. `chat.example.com`).
4. Save.

This must match `APP_ORIGIN` **character-for-character**: same scheme
(`https://`), same host, **no trailing slash**. `APP_ORIGIN` is set as a
chart value (`appOrigin` in `values.yaml`), and the app builds the callback
URL as `APP_ORIGIN + /auth/google/callback` at runtime — any mismatch here
(http vs https, a trailing slash, wrong subdomain) surfaces as Google
rejecting the callback.

> **`redirect_uri_mismatch` is the single most common first-deploy failure.**
> If login fails immediately after the OAuth screen with that error, this is
> the first thing to check — re-read the URI in the console against the exact
> value of `APP_ORIGIN` in the deployed values, byte for byte.

Local dev uses `http://localhost:4200` because Angular's dev server proxies
the callback to the API. Add
`http://localhost:4200/auth/google/callback` to the existing client's
authorized redirect URIs before testing the local login round-trip.

## Release / rollback procedure

### Release flow

1. Tag a release: `git tag v0.x.y && git push origin main v0.x.y`.
2. `.github/workflows/release.yml` builds and pushes
   `ghcr.io/lkroon/chatty:v0.x.y`.
3. The same workflow commits the new `imageTag` into
   `charts/chatty/values.yaml`, with `[skip ci]` in the commit message
   so the bump commit doesn't retrigger CI.
4. Argo CD (automated sync, self-heal enabled) notices the values change and
   syncs the cluster to the new image — no manual `kubectl` step for a normal
   release.

### Rollback is one-way for schema

**Reverting `imageTag` rolls the code back. It does not roll the database
schema back.** Two things make this true and neither is optional:

- Migrations run as a Helm hook (`post-install,pre-upgrade`), **not on app
  boot**. They run once, at sync time, against whatever schema state the
  database is currently in — they never run backwards.
- `revisionHistoryLimit: 1` means the Deployment keeps no prior ReplicaSet to
  fall back to beyond the immediately preceding one, and Argo CD's self-heal
  will re-apply the chart's current desired state (including the current
  `imageTag`) if anything drifts — there is no "undo" button that also
  reverts the schema.

So: if you revert `imageTag` to an older release after a migration has
already run, you get **old code running against new schema**. That only
works if the migration was written to be backward-compatible with the
previous code — which is not true by default.

**Practical consequence:** any migration that drops a column, narrows a
column's type, or removes a table that older code still reads/writes must be
split across **two releases**, not shipped as one:

1. **Release N:** add the new column/table and backfill it. Old code and new
   code both still work against this schema (old code ignores the new
   column; new code writes to it).
2. **Release N+1, later:** once you're confident you won't roll back past
   release N, ship the migration that actually drops/narrows the old column
   or table.

A migration that drops or narrows something in the *same* release that
starts depending on the new shape is **not rollable at all** — reverting
`imageTag` after it runs will leave you with code that expects a column the
database no longer has.

### Provider migration requires full-stack rollback

For this OpenRouter release, reverting only `imageTag` is **not valid**: the
previous image reads `OPENCODE_*` while the new chart and Secret runbook supply
`OPENROUTER_*`. Restore the previous image, the **entire `charts/chatty`
directory** (values and templates), and the Secret key names and values together
as one reviewed change. Restoring the whole chart also removes the new backfill
CronJob through Argo CD pruning. Keep both provider keys with their own values
temporarily if rollback must remain available, and rehearse that exact
full-stack rollback before release. Migrations 0007 and 0008 are additive and
need no down migration, but the provider configuration must always match the
running image.

### Rolling back code and configuration

If you need to revert to a previous image and are certain no schema-breaking
migration has run since (or the migration was written to be
backward-compatible per above), and the provider configuration matches that
image:

```sh
# Restore the entire chart and out-of-band Secrets for the target release.
git restore --source=<target-release> -- charts/chatty
# Restore the target release's Secret key names and values out-of-band too.
git add charts/chatty
git commit -m "chore: roll back full stack to v0.x.y [skip ci]"
git push
```

Confirm the target chart renders and the new backfill CronJob is absent after
Argo CD prunes it.

Argo CD self-heal picks up the commit and syncs. Do **not** `kubectl edit` or
`kubectl set image` the Deployment directly — Argo CD will revert a
hand-applied change back to whatever's in the chart within its next
reconcile. The git commit is the only durable way to change what's deployed.

## Secret-refresh runbook

To rotate or update any of the five keys in `chatty-auth` (e.g. a
rotated `OPENROUTER_API_KEY`, a new `SESSION_SECRET`), re-create the Secret and
restart the Deployment to pick it up — the app reads env vars at process
start, it does not watch the Secret for changes.

During the OpenCode migration window, include `OPENCODE_API_KEY` with its
original value in the restricted env file for manual applies; otherwise a
current-only apply can delete it from last-applied configuration. Bootstrap
script reruns carry the existing value forward without printing it (an explicit
env value takes precedence).

```sh
kubectl -n chatty create secret generic chatty-auth \
  --from-env-file=.env --dry-run=client -o yaml | kubectl apply -f -
kubectl -n chatty rollout restart deployment/chatty
```

(`.env` here is the minimal five-key file described in
[Secret creation runbook](#secret-creation-runbook) above, plus temporary
`OPENCODE_API_KEY` during migration, not the dev `.env`.)

### Remove the temporary OpenCode rollback key

After the rollback window closes, remove `OPENCODE_API_KEY` from the restricted
env file first; omitting it there alone does not remove the live cluster key.
Then run:

```sh
kubectl -n chatty patch secret chatty-auth --type=merge \
  -p '{"data":{"OPENCODE_API_KEY":null}}'
kubectl -n chatty create secret generic chatty-auth \
  --from-env-file=.env --dry-run=client -o yaml | kubectl -n chatty apply -f -
kubectl -n chatty rollout restart deployment/chatty
```

The patch removes the live key even when it is absent from last-applied
configuration; the apply clears the old last-applied entry. Verify key names
only, never Secret data:

```sh
kubectl -n chatty get secret chatty-auth \
  -o go-template='{{range $key, $value := .data}}{{$key}}{{"\n"}}{{end}}'
```

`OPENCODE_API_KEY` must not appear. Once absent, subsequent script reruns omit
it unless it is explicitly supplied again.

### Argo CD self-heal and manual changes

Argo CD has self-heal enabled on the `chatty` Application: **anything
applied by hand to the `chatty` namespace that conflicts with what the
chart declares gets reverted**, usually within a few minutes. This is why the
secret-refresh procedure above only ever touches the `Secret` and does a
`rollout restart` — both of those are safe:

- The `chatty-auth` Secret is created **out-of-band** and is not part
  of the chart's rendered manifests, so Argo CD doesn't manage it and won't
  revert changes to it.
- `kubectl rollout restart` doesn't change the Deployment's declared spec (no
  drift from the chart's desired state), so self-heal has nothing to correct.

**Do not** `kubectl edit deployment/chatty` or `kubectl apply` a
modified Deployment/Service/Ingress manifest directly — those *are* managed
by the chart, and a hand-applied change to them will be silently reverted by
self-heal on the next reconcile, which is confusing to debug if you don't
know to expect it. If you need a temporary change to a chart-managed
resource (e.g. for local debugging), pause auto-sync on the Application in
the Argo CD UI first.

## GHCR package visibility (one-time)

The first `v*` tag push creates the `ghcr.io/lkroon/chatty` package as
**private** by default. Every Argo CD sync after that will fail to pull the
image (`ImagePullBackOff`) until the package is made public, or the cluster
is given credentials to pull it.

**Default assumption for this project: make it public.** Steps:

1. GitHub → the repo/org's **Packages** tab → `chatty`.
2. **Package settings** → **Change visibility** → **Public**.

This is a one-time, manual step — it is not automatable from the `release.yml`
workflow (package visibility isn't something the `GITHUB_TOKEN` used by that
workflow can change).

**Alternative, if you don't want the image public:** add `imagePullSecrets`
to the chart's Deployment plus a `kubernetes.io/dockerconfigjson` Secret
created out-of-band (same pattern as `chatty-auth`) with a GHCR
read token. This is not the default for this project — only do it if the
operator explicitly decides against making the package public.

## Google briefing setup

The daily briefing (Today screen) reads the user's Google Calendar and Gmail via an extra, opt-in OAuth grant. Before the briefing goes live, complete the following prerequisites:

- [ ] **P1** — In Google Cloud Console → *APIs & Services → Library*, enable **Google Calendar API** and **Gmail API** for the existing project.
- [ ] **P2** — *APIs & Services → Credentials* → the existing OAuth 2.0 Client ID → **Authorized redirect URIs** → add both:
  - `https://chat.lkroon.nl/auth/google/connect/callback`
  - `http://localhost:4200/auth/google/connect/callback`
- [ ] **P3** — *APIs & Services → OAuth consent screen* → **Data Access** → add scopes:
  - `https://www.googleapis.com/auth/calendar.readonly` (sensitive)
  - `https://www.googleapis.com/auth/gmail.readonly` (**restricted**)
- [ ] **P4** — Set the app's **Publishing status** to **In production**. Do **not** leave it in *Testing*: in Testing, refresh tokens expire after 7 days and the briefing silently dies every week. Unverified + In production works for up to 100 users behind a one-time "Google hasn't verified this app" interstitial.
- [ ] **P5** — Generate the token-encryption key and add it to the cluster Secret:
  ```bash
  openssl rand -base64 32
  kubectl -n chatty create secret generic chatty-auth \
    --from-literal=GOOGLE_TOKEN_ENCRYPTION_KEY='<paste>' \
    --dry-run=client -o yaml | kubectl -n chatty patch secret chatty-auth --patch-file=/dev/stdin
  ```

## Google write tools

The model can propose a calendar event, a task or an email as a card the user must confirm. Before turning this on, complete the following prerequisites:

- [ ] **P1** — Google Cloud Console → *APIs & Services → Library* → enable **Google Tasks API** (Calendar and Gmail were already enabled by the briefing setup above).
- [ ] **P2** — *APIs & Services → OAuth consent screen → Data Access* → add three scopes:
  - `https://www.googleapis.com/auth/calendar.events` (sensitive)
  - `https://www.googleapis.com/auth/tasks` (sensitive)
  - `https://www.googleapis.com/auth/gmail.send` (**sensitive**, not restricted — sending is a lower tier than drafting, because `gmail.compose` implies mailbox access. `gmail.readonly` from the briefing setup already put this project in the restricted bucket, so this adds no new verification burden.)
- [ ] **P3** — Confirm the publishing status is still **In production** (not *Testing* — there refresh tokens expire after 7 days).
- [ ] **P4** — After deploying, **reconnect** the Google account: existing `google_connections` rows hold a refresh token granted for the two read-only scopes only, and Google will refuse a write call with `insufficient permissions`. Visit `/auth/google/connect` (e.g. `https://<host>/auth/google/connect`) while logged in and accept the larger consent screen: that route always sends `prompt=consent`, and its callback upserts the connection with the scopes Google returns, so it re-grants in place — there is no Disconnect button in the UI. The confirm endpoint detects the old grant and says exactly this, so a missed reconnect fails loudly rather than silently.
- [ ] **P5** — Set `GOOGLE_WRITE_TOOLS_ENABLED=true` in the cluster (chart value `app.googleWriteToolsEnabled`). With it unset or `false`, none of the three tools is offered to the model and behaviour is exactly as before this feature.

Enabling write tools is a two-step rollout: deploy with `googleWriteToolsEnabled: false` first (the migration and endpoints ship inert), then flip the value and reconnect the Google account. The reverse is equally safe — turning it back off stops the tools being offered without touching any stored proposal.

**The flag is not a kill switch, and this is deliberate.** It controls one thing: whether the three write tools are offered to the model. With it off nothing new can ever be proposed, but `POST /api/proposals/:id/confirm` keeps working, so a card already on screen can still be confirmed or discarded by the person looking at it. That is the safe asymmetry — turning the flag off must not strand a decision the user has already been asked to make. If you need pending proposals to go dead as well (an incident, a compromised model), discard them from the cards or add a `writeToolsEnabled()` check at the top of `ProposalsService.confirm`; there is deliberately no such check today.

## Diagnosing tool failures

Every failed tool call writes one row to `tool_call_errors` as it happens
(not at the end of the exchange, so a request that dies mid-loop still
leaves the record). The chip in the UI says *that* a call failed;
this table says why, and carries the arguments the model produced — which
is usually the whole answer.

Metadata only, by design. There is no column for fetched page text or
search snippets: those are ephemeral on purpose, both because they are a
stranger's words and because a stored page is a prompt injection with a
longer shelf life. `detail` is our own sentence about the failure, never a
remote response body. Rows cascade away with the message, so deleting a
conversation deletes its diagnostics too.

What is failing lately, and how often:

```sql
SELECT failure_kind, tool_name, count(*), max(created_at) AS latest
FROM tool_call_errors
WHERE created_at > now() - interval '24 hours'
GROUP BY 1, 2
ORDER BY 3 DESC;
```

The arguments behind a run of failures — the query that identified the
streamed-tool-call bug this table was built after:

```sql
SELECT created_at, tool_name, failure_kind, raw_arguments, detail
FROM tool_call_errors
WHERE failure_kind = 'invalid_arguments'
ORDER BY created_at DESC
LIMIT 20;
```

An empty or truncated `raw_arguments` across several calls in the same
message points at reassembly in `OpenrouterClient`, not at the model.

Blocked URLs are worth reading on their own — each one is either a model
talked into aiming at the private network or a public host redirecting
there:

```sql
SELECT created_at, account_id, raw_arguments, detail
FROM tool_call_errors
WHERE failure_kind = 'blocked_url'
ORDER BY created_at DESC;
```

The kinds are listed in `apps/api/src/tools/tool-failure-kind.ts`. There is
deliberately no check constraint on the column: a new failure mode should
be one line in a union type, not a migration, and an unrecognized kind is
still a row worth having.

Nothing in the running app reads this table, and there is no HTTP route to
it — it is for whoever is holding a `psql` prompt after a bad day.
