# OptiFeed — Branch, CI and Deployment Workflow

Last verified: 2026-12-15 (promotion #1045, section 10). Deployment policy set
2026-10-26 (section 1), reconciled across the repository on 2026-10-31 (#323),
and reconfirmed by the owner on 2026-11-04: the repository allowlist is
authoritative (D7).

This document is the operational contract for how code reaches staging and
production. `CONTRIBUTING.md` covers the day-to-day developer workflow; this
document covers the pipeline itself, what is verified, and what is still
blocked on manual action.

**Policy authority.** This document, together with
[ADR-0001](./adr/0001-deployment-model.md), is the single authoritative
statement of which branches deploy. `CONTRIBUTING.md`, `README.md`,
`HANDOFF.md`, `docs/vercel-deployment-checklist.md` and the agent mission rules
in `docs/missions/` point here instead of restating the matrix. If another
document disagrees, this one wins: fix the other document, do not fork the
policy.

**Owner decision D7 (2026-10-26, reconfirmed 2026-11-04).** OptiFeed deploys
`main` + `staging` and nothing else. The global OpenCode deployment-governance
default (`main` + `develop`) does **not** apply to this repository: `develop` is
validation-only, and `staging` is a deployment branch. Mission decision D7
records the override, and the repository configuration in
`apps/web/vercel.json` is authoritative.

Container deployment (`Dockerfile`, `docker-compose.yml`, environment matrix) is
documented separately in [`docs/operations/deployment.md`](./operations/deployment.md);
it is not part of the Vercel pipeline and does not affect it.

---

## 1. Branch and deployment matrix

| Branch | Role | CI validation | Application deployment | Database migrations |
| --- | --- | --- | --- | --- |
| `feature/*`, `fix/*`, `refactor/*`, `docs/*`, `audit/*`, `chore/*` | One task, one developer | PR checks | **No** | No |
| `develop` | Shared integration / reconciliation | Push + PR checks | **No** — CI validation only | No |
| `staging` | Release candidate and **preview** branch | Push + PR checks | **Yes — preview** | No (production schema only) |
| `main` | Production source of truth | Push + PR checks | **Yes — production** | **Yes** — production deploy only |

```
feature/* ──PR──▶ develop ──PR──▶ staging ──PR + Jeff──▶ main
                                    │                    │
                             staging preview      production deploy
```

**Decision (Jeff, 2026-10-26, reconfirmed 2026-11-04): only `staging` and
`main` deploy**, to reduce deployment cost. This is decision **D7**. Do not
"fix" the repository to match the global `main` + `develop` default: the owner
has confirmed that the repository policy wins.

- `develop` stays the reconciliation branch but does **not** deploy. It is
  validated by CI only. Agents never deploy `develop` by any route (Vercel Git
  integration, CLI, SHA deploy, hook or CI).
- `staging` is the preview environment. It deploys on every push and runs with
  production credentials (section 6) — treat it as production, not a sandbox.
  When a deployed preview is needed, promote `develop` to `staging` (section 5.2).
- `main` is production and is only ever advanced by a reviewed promotion.

## 2. What actually triggers a deployment

There is exactly one deployment mechanism: **the Vercel Git integration**.

- Vercel project: `opti-feed-web` (`prj_yEDONYNBLSlRauAZtTDL4xNkAJTA`).
- Linked repository: `J-Akiru5/OptiFeed`.
- Root directory: `apps/web`.
- Production branch: `main`.
- Deploy hooks: none.
- GitHub Actions deploy workflow: none (the original `deploy.yml` was removed
  in commit `b1fc763`; CI never deploys).
- Container build workflow: `.github/workflows/docker.yml` runs `docker build`
  on changes to the image inputs, with no registry push and no secret. It is
  build-only and is not a deployment path.

Deployment eligibility is restricted in `apps/web/vercel.json`:

```json
{
	"git": {
		"deploymentEnabled": {
			"*": false,
			"**": false,
			"main": true,
			"staging": true
		}
	}
}
```

`*` and `**` are both set to `false` because Vercel matches branch names with
minimatch, where `*` does not cross `/`. Without `**`, a branch such as
`audit/phase-1-critical` would still be eligible.

Consequences:

- Pushes to work branches (`feature/*`, `fix/*`, …) create **no** Vercel deployment.
- Pull requests from work branches get **no** preview deployment. This is
  intentional: preview deployments inherit production credentials (section 6),
  so they are not a safe review surface. Re-enable them only after
  Preview-scoped credentials are isolated. Deployment Protection is necessary
  but not sufficient: it gates who can open the deployment, it does not isolate
  the data.
- Pushes to `staging` and `main` deploy. Pushes to `develop` do not.
- `staging` runs in Vercel's **Preview** environment and `main` in
  **Production**; both carry the production credentials listed in section 6.

### 2.1 Deployment Protection is required for preview deployments

The `staging` deployment is a preview that runs with production credentials and
the production database (section 6). Its URL must therefore not be a public,
anonymous application surface. **Vercel Deployment Protection is a required
control, not optional hardening.**

- **Scope:** Preview deployments (this includes `staging`). Production (`main`)
  must stay publicly reachable.
- **Path:** Vercel Dashboard → project `opti-feed-web` → **Settings** →
  **Deployment Protection**.
- **Enable:** Vercel Authentication (or an equivalent owner-approved protection
  mode) for Preview deployments, then save the change.
- **Verify:** from a logged-out or incognito browser, opening the `staging`
  deployment URL prompts for Vercel authentication instead of rendering the
  app. Opening the production URL still serves the app without a Vercel login.
- **Bypass tokens:** if automation needs a protection-bypass token, store it in
  Vercel or GitHub secrets. Never commit it.

**This control cannot be verified from the repository.** `apps/web/vercel.json`
controls which branches deploy, not who can open a deployment. The drift check
asserts that this requirement stays documented; only the owner can confirm the
dashboard setting and the logged-out behaviour. A passing `vercel.json` check is
not evidence that protection is enabled.

#### 2.1.1 Accepted risk: protection is not confirmed enabled (2026-11-04)

**Status: unverified, accepted by the owner on 2026-11-04.** The control above
remains the requirement; it is simply not confirmed in place, and releases are
not gated on confirming it.

The consequence, stated plainly: a `staging` (preview) URL that becomes known
reaches the application with production credentials and the production dataset.
Preview deployments for pull requests are disabled in `apps/web/vercel.json`, so
the number of reachable preview URLs is small and they are not published by this
repository — but that limits discovery, it is not access control.

Reopening conditions, any one of which ends this acceptance:

- evidence of unauthorised access to a preview deployment;
- a decision to re-enable pull-request previews;
- a new collaborator or integration that can read deployment URLs.

When the setting is enabled, replace this subsection with the date it was
enabled and the result of the logged-out verification step above. Do not delete
the requirement in 2.1 itself — `scripts/ops/deployment-policy.mjs` asserts that
it stays documented.

Deployment Protection gates access; it does **not** isolate data. The shared
database decision in section 6 stands, and a protected preview still writes
production records.

Two honest caveats:

1. Vercel applies this configuration from the repository content, so it only
   takes effect for commits that contain `apps/web/vercel.json`. A long-lived
   branch that never merges this change remains deployable.
2. Enforcement is configured statically. The allowlist took effect when this
   change reached `develop`; `staging` started deploying when it first reached
   `staging` through a promotion. The proof is the absence of a deployment for
   `develop` pushes and a deployment for `staging` pushes (section 10).

## 3. CI validation

Workflow: `.github/workflows/ci.yml`, single job `quality`.

Triggers:

- `push` to `develop`, `staging`, `main`
- `pull_request` targeting `develop`, `staging`, `main`
- manual `workflow_dispatch`

Steps: pnpm install (`--frozen-lockfile`, whose guarded root `postinstall`
generates the Prisma client when the schema is present) → security-override
check → deployment-policy drift check (`scripts/ops/deployment-policy.mjs` plus
its tests) → Prisma client generation → Prisma schema validation → Biome lint →
TypeScript typecheck → Vitest unit tests → API-route authentication gate →
`next build` with dummy credentials.

Guarantees:

- CI never deploys.
- CI never uses a real database. `DATABASE_URL` and `DIRECT_URL` are dummy
  values; the build calls `next build` directly rather than `pnpm build`, and
  the build script itself now skips migrations unless `VERCEL_ENV=production`.
- CI holds `contents: read` only.
- Pull-request runs are cancelled when superseded; integration and deployment
  branch runs always finish so their result is a trustworthy gate.

The `quality` job also runs the deployment-policy drift check
(`scripts/ops/deployment-policy.mjs` and
`scripts/ops/__tests__/deployment-policy-drift.test.mjs`). It fails when
`apps/web/vercel.json` stops being exactly `main` + `staging`, or when this
document's allowlist block disagrees with the config. It does not need a new
required check: it runs inside `quality`.

Not covered by the `quality` job (run manually when relevant): Playwright
end-to-end specs (need a database and a running server) and Vercel **dashboard**
settings such as Deployment Protection and environment variables. The container
image (`Dockerfile` / `docker-compose.yml`) has its
own build-only workflow, `.github/workflows/docker.yml`: `docker build` with the
Dockerfile's default arguments, no push and no secrets. Firmware compilation has
its own `Firmware` workflow (`.github/workflows/firmware.yml`): it runs on
`firmware/**` changes, compiles the ESP32 sketch with `arduino-cli`, and never
flashes or deploys a device.

Required check contexts: `quality` (displayed as `CI / quality` in the
pull-request checks list) and `bundle budget + latency`. The current required
checks and the recommended additions are recorded in
[`ci-required-checks.md`](./ci-required-checks.md).

## 4. Migrations during a build

`apps/web/package.json`:

```
prisma generate && node scripts/migrate-if-production.mjs && next build
```

`apps/web/scripts/migrate-if-production.mjs` runs `prisma migrate deploy` **only
when `VERCEL_ENV=production`**, i.e. only for the production deployment of
`main`. Every other context skips:

| Context | `VERCEL_ENV` | Migrations |
| --- | --- | --- |
| `main` deployment | `production` | Applied |
| `staging` deployment | `preview` | Skipped |
| any preview | `preview` | Skipped |
| local `pnpm build` | unset | Skipped |
| GitHub Actions | unset | Skipped |

This preserves the established production release mechanism (a merged
migration reaches production with the production deployment) while stopping
staging and preview builds from mutating the production schema. A failed
production migration fails the deployment instead of shipping an app against an
unmigrated schema.

## 5. Release procedure

### 5.0 Promotion authority

Agents implement, push their task branch and stop at `develop`. A promotion is
always a reviewed pull request, and it happens only when **commanded**:

- **Jeff** commands every promotion by default.
- The **OpenCode lead** may command a promotion only under Jeff's explicit
  standing authorization for that mission, recorded in a document under
  `docs/missions/`. Without that recorded authorization the lead merges into
  `develop` and stops.

Nothing promotes itself. A merge into `develop` is not a release, not a
promotion and not a deployment. Each promotion is a separate command:
`develop` → `staging`, then `staging` → `main`. The merge commits are the
evidence of who commanded which step.

### 5.1 Feature → `develop`

1. Branch from the latest `develop`: `git switch -c feature/<task>`.
2. Implement, keeping the branch scoped to one task.
3. Run `pnpm lint && pnpm typecheck && pnpm test`.
4. Push and open a PR **into `develop`** using the PR template.
5. The other developer reviews. Merge only with `quality` green.
6. Delete the branch after merge.

### 5.2 `develop` → `staging` (release candidate)

Preconditions — all of them, not a subset:

- No intended PR is still open against `develop`.
- `git log --oneline origin/staging..origin/develop` contains only intended
  work.
- CI is green on `develop`'s tip.
- Migrations and environment changes are described in the PR.
- The candidate SHA is recorded in the PR body.

```bash
git fetch origin --prune
gh pr create --base staging --head develop \
  --title "release: promote develop to staging" \
  --body "Candidate: <sha> ..."
```

Merge only after the PR's `quality` check passes and the promotion is commanded
(section 5.0). The merge deploys `staging` (the preview environment). Validate
against that `staging` deployment plus review of this promotion diff. Record the
validated SHA, then run the smoke test in section 7.

### 5.3 `staging` → `main` (production)

Preconditions:

- The candidate SHA passed CI and its `staging` deployment built successfully.
- Smoke tests pass against the `staging` deployment of that SHA.
- `git diff origin/main...origin/staging` contains only the intended release.
- A database backup exists if the release contains migrations.
- Jeff commands the promotion (section 5.0).

The promotion is merged by Jeff, or by the OpenCode lead under a standing
authorization recorded in `docs/missions/`. The merge triggers the production
deployment and, for `main` only, `prisma migrate deploy`.

### 5.4 Release pull request

The `staging` → `main` pull request is opened by
`.github/workflows/release-pr.yml` on manual `workflow_dispatch`. The workflow
runs as `github-actions[bot]` with the repository `GITHUB_TOKEN`, creates the PR
(or exits if one is already open), and does nothing else: it never approves,
merges, tags or deploys.

Why the bot: GitHub does not allow a pull-request author to approve their own
PR, and `main` requires one approving review with administrators enforced
(section 9). A bot-authored PR lets Jeff review and approve a promotion he
opened without weakening the gate. To let the bot create the PR, the repository
setting **Allow GitHub Actions to create and approve pull requests** is enabled;
the approval half of that setting is unused.

The human gate is unchanged: `quality` must pass, the bot cannot approve or
merge, and only Jeff merges `main`. The current release is PR #1045 (merged
2026-12-15); PR #79 was the first bot-authored release PR.

### 5.5 Hotfix

Branch from `main`, PR into `main`, Jeff approves and merges, deploy and verify.
Then open a separate reconciliation PR from that fix branch (or `main`) into
`develop`. Never rely on an automatic back-merge, and never assume `main` and
`staging` are identical after a hotfix.

## 6. Shared staging/production database — accepted decision

Decision (2026-10-21): OptiFeed is still in the prototyping stage, so staging
and production intentionally use the same Supabase project and the same Vercel
environment variables. No separate staging database is provisioned. Imported
data is accepted as disposable for this phase.

The Vercel project has one set of variables scoped to both `production` and
`preview`:

| Variable | Scope |
| --- | --- |
| `DATABASE_URL` | production + preview |
| `DIRECT_URL` | production + preview |
| `NEXT_PUBLIC_SUPABASE_URL` | production + preview |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | production + preview |
| `SUPABASE_SERVICE_ROLE_KEY` | production + preview |
| `DEVICE_TOKEN` | production + preview |
| `OPENCODE_GO_API_KEY` | production + preview |
| `GEMINI_API_KEY` | production + preview |

Consequences:

- The `staging` deployment reads and writes production data. A smoke test that
  logs a sample, creates a user, or sends a feed command changes real records.
- Migrations are still gated: only the production deployment of `main` runs
  `prisma migrate deploy`. `staging` builds skip migrations, so a staging build
  cannot change the schema.
- Branch deployments are limited to `staging` (Preview) and `main`
  (Production), both with the production access listed above.
  Pull-request previews remain disabled.

Rules while this decision stands:

- Do not run destructive tests (bulk deletes, resets, load tests) against
  staging. Use a local database for that.
- Never run `prisma migrate reset` anywhere except a local database.
- Treat every staging data change as a production data change.

Revisit this decision when real customer data, external users, paid tenants, or
a production incident window makes shared data unacceptable. The isolation
steps, when needed, are:

1. Create a separate Supabase project for staging.
2. Apply migrations to it from a trusted machine.
3. Add **Preview-only** values for the variables above in Vercel, keeping the
   current values scoped to **Production only**.
4. Redeploy `staging` and confirm a record created there does not appear in
   production.

## 7. Pre-production smoke test

Run against the `staging` deployment of the candidate SHA. Because `staging`
shares the production database (section 6), every write step below changes
production data — use a disposable account/pond and do not run these steps while
production users are active.

- [ ] Login with a disposable account; session persists across a refresh.
- [ ] Dashboard loads pond, device status, and next feeding time.
- [ ] Log Sample writes a biomass log and shows the volume preview.
- [ ] Growth/FCR page renders the new log.
- [ ] Schedule pause/resume reflects on the device record.
- [ ] `/api/health` returns a healthy response.
- [ ] No `[obs]` error burst in the Vercel function logs.

Record the results in the promotion PR. A build that deployed is not a smoke
test.

## 8. Rollback

- **Application:** Vercel → Deployments → previous production deployment →
  Instant Rollback. This changes the served build only.
- **Migrations:** rollback does **not** revert schema changes. If a migration
  is the problem, write a forward fix migration; do not hand-edit the
  production schema or restore a backup without Jeff's explicit decision.
- **Pre-production:** roll back the `staging` deployment with Instant Rollback
  or promote the previous known-good SHA, then fix forward on `develop`.

## 9. Branch protection

Configured after the branch reconciliation, on `develop`, `staging`, and
`main`:

| Setting | `develop` | `staging` | `main` |
| --- | --- | --- | --- |
| Require pull request | Yes | Yes | Yes |
| Required approvals | 0 (author may merge with green CI) | 0 | 1 |
| Dismiss stale approvals | — | — | Yes |
| Required status checks | `quality`, `bundle budget + latency` | `quality`, `bundle budget + latency` | `quality`, `bundle budget + latency` |
| Require branch up to date | No | No | No |
| No force pushes | Yes | Yes | Yes |
| No deletions | Yes | Yes | Yes |
| Enforce for admins | Yes | Yes | Yes |

`main` additionally requires one approval. Jeff merges it, or the OpenCode lead
does under a standing authorization recorded in `docs/missions/` (section 5.0).
GitHub cannot express "Jeff specifically must approve" without a second reviewer,
so the human rule stands: no agent promotes `main` without that authorization.

## 10. Verification record

| Claim | Status | Evidence |
| --- | --- | --- |
| Default branch is `staging` | Verified on GitHub | API `default_branch = staging`; `ls-remote --symref origin HEAD` → `refs/heads/staging` |
| `develop` does not deploy | **Verified 2026-10-31** | `apps/web/vercel.json` has no `develop` entry, so `**: false` applies; no deployment was created for the `develop` pushes of the v1.34.0/v1.34.1 integrations |
| `staging` deploys (preview) | **Verified 2026-10-31** | `apps/web/vercel.json` `deploymentEnabled.staging = true`; promote #395 (`e11f762`, v1.34.1) built a Ready preview |
| `main` deploys (production) | **Verified 2026-10-31** | Production promote #397 (`cc876e1`, v1.34.1) built a Ready production deployment; `/api/health` ok, `/en/privacy` read 1.34.1 |
| `staging` build skips migrations | Verified | Deployment log: `[migrate] skipped (VERCEL_ENV=preview)` |
| Allowlist matches this document | **Guarded in CI** | `scripts/ops/deployment-policy.mjs` runs inside `quality` and asserts the exact `git.deploymentEnabled` set (`main`/`staging` true, `*`/`**` false, every other branch false) plus this document's block |
| Deployment Protection on previews | **Required — not verifiable from the repository** | Dashboard-only control: Vercel → project `opti-feed-web` → Settings → Deployment Protection → Vercel Authentication for Preview (section 2.1). The owner must enable and verify it |
| Production approval gate | **Discrepancy found 2026-12-15 — not verified** | Documented as PR required, 1 approval, `quality`, admins enforced (section 9), but PR #1045 merged with **no recorded approving review**, and `GET /repos/J-Akiru5/OptiFeed/branches/main/protection` returns 404 to a non-admin token (GitHub also returns 404 when protection exists and the caller lacks admin, so the API cannot settle it). Owner must confirm the settings in the GitHub UI |
| CI validates PRs into `develop`/`staging`/`main` | Verified | PR #50 `quality` pass; PR #51 `quality` pass |
| CI validates pushes to `develop`/`staging`/`main` | Verified | Runs 39537076187 and 39538117781, both pass |
| Firmware compiles | Verified | `Firmware` workflow `compile` success on `aa88ef2` and `6d858d6` |
| Release PR is bot-authored | **Verified 2026-12-15** | PR **#1045** opened by `release-pr.yml` with author `app/github-actions` (same mechanism as #79); `quality` + `bundle budget + latency` + Vercel green |
| Database migrations | **Verified 2026-12-15 — partly inferred** | 28/28 applied at v1.34.1; release #1045 added `apps/web/prisma/migrations/20261215120000_configurable_feeding` (prefix unique — the duplicate `20261104130000` pair predates this release and is already in `main`). Application in production is **inferred**, not observed: production builds run `prisma migrate deploy` and the build for `b2304fa9` succeeded; the build log and `_prisma_migrations` were not read |
| `develop`/`staging` protection | Configured on GitHub | PR + `quality` + `bundle budget + latency`, no force push, no deletion, admins enforced |
| Staging database | Shared with production **by decision** (section 6) | — |
| Container image builds | **Configured, not yet observed** | `.github/workflows/docker.yml` runs `docker build` with the Dockerfile defaults (no push) when its inputs change; the first run happens after merge |
| Production deploy executed | **Verified 2026-10-31** | v1.34.1 is live on `main` (PR #397) |
| Production deploy executed (configurable feeding) | **Verified 2026-12-15** | PR **#1045** merged `staging` → `main` at **`b2304fa9`** (parent `3114cb3f`, the #1044 merge); Vercel status "Deployment has completed" (deployment `2Z63Qw5WM1CBE16v4e97DeUAksHH`); `https://pakaonai.syntaxure.dev/api/health` → `{"status":"ok"}`; `origin/main` and `origin/staging` trees identical (0 files differ) after the merge |
| Pre-release database backup (section 5.3) | **Not met — owner action outstanding** | No pre-migration dump recorded for #1045. `docs/operations/backup-and-recovery.md` §4.1 (provider backup/PITR) is still entirely "Not verified" and issue **#672** is open. The CI `restore-drill.yml` passed for the candidate SHA (2026-12-15) but covers only the logical dump path against a disposable container, not a provider recovery point |
| Pre-production smoke test (section 7) for the #1045 candidate | **Not run** | Recorded as not run rather than assumed; section 7 states a build that deployed is not a smoke test |
| Promotion command (section 5.0) for #1045 | **Not verified** | PR merged by `Karlcalimotan`; no standing authorization for the OpenCode lead exists under `docs/missions/`. Record who commanded this promotion |

Rows that described the pre-2026-10-26 configuration (`develop` deployed,
`staging` did not) were removed on 2026-10-31 because the allowlist and the
promotion record contradict them; the history remains in Git.

## 11. Manual actions that remain with Jeff

1. Enable and verify Vercel Deployment Protection for Preview deployments
   (section 2.1): Project `opti-feed-web` → Settings → Deployment Protection →
   Vercel Authentication for Preview. Then open the `staging` URL logged out and
   confirm it asks for a Vercel login while the production URL does not. This is
   a dashboard setting; the repository cannot verify it.
2. Command each promotion (section 5.0). An agent may only promote under a
   standing authorization recorded in `docs/missions/`.
3. Confirm GitHub plan/permissions for required reviewers, if enforcement of a
   second human approval on `main` is required beyond the current settings.
4. Confirm `main` branch protection is actually configured (section 9).
   Observed 2026-12-15: `GET /repos/J-Akiru5/OptiFeed/branches/main/protection`
   returns 404 to a non-admin token and PR #1045 merged with **no recorded
   approving review** — either protection is off, it was bypassed, or the API
   simply hides it from non-admins. Only the repository settings can settle it.
5. Revisit the shared staging/production database decision when real customer
   data, external users, or paid tenants arrive (section 6).

Completed on 2026-10-21: the three unused CI secrets
(`DATABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`,
`NEXT_PUBLIC_SUPABASE_ANON_KEY`) were deleted; the `audit/phase-1-critical`
fixes and PR #45 were merged through the normal PR flow.
