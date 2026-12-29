# Contributing

## Prerequisites

- Node.js 20+ (CI uses Node 22)
- Yarn 4 (Berry), pinned via `packageManager: yarn@4.18.1` and run through
  [Corepack](https://nodejs.org/api/corepack.html): `corepack enable` once, or call
  `corepack yarn …` (always at the repo root)

## Install

From the repository root:

```bash
yarn install
```

Workspaces: `backend` (API), `frontend` (Vite + React), `shared` (shared TypeScript types).

## Database

```bash
yarn db:migrate
```

Production is Postgres — set `DATABASE_URL` (see `backend/.env.example`). With it
unset the backend falls back to a SQLite file (`backend/data/cashflow.sqlite`); that
fallback exists so unit tests get a per-PID temp DB and is not a supported runtime.

## Run the app

API + Vite together:

```bash
yarn dev
```

- API: `http://localhost:3001`
- UI: `http://localhost:5173` (proxies `/api` to the API)

### Run workspaces separately

Backend only:

```bash
yarn workspace cashflow-backend run dev
```

Frontend only (API must already be on port 3001):

```bash
yarn workspace frontend run dev
```

## Checks

```bash
yarn ci
```

Runs workflow tests (`test:workflows`), shared contract tests, backend `typecheck`,
unit tests, **integration tests**, backend `build`, frontend `vitest`, frontend
production `build`, frontend `lint`, and frontend `lint:palette`. The integration
suite needs Postgres (`TEST_DATABASE_URL`, default `localhost:5432` — see
`backend/test/integration/_setup/pgTestDb.ts`). `yarn ci` does **not** run backend
lint or `yarn audit:code`. CI runs both, as the `backend-lint` and `code-audit`
jobs, and `code-audit` is a required status check.

Without a local Postgres (agents never use Docker), run this set and let CI run
the integration suite:

```bash
yarn workspace cashflow-backend run test
yarn workspace cashflow-backend run typecheck
yarn workspace cashflow-backend run lint
yarn workspace frontend run test
yarn workspace frontend run tsc -b
yarn workspace frontend run lint
yarn workspace frontend run build
yarn audit:code
```

## Code health: dead code, complexity & duplication

[**fallow**](https://github.com/fallow-rs/fallow) (`.fallowrc.json`) is the single static-analysis engine. It reports dead code (unused files/exports/types/deps, circular deps), function complexity / CRAP scores, and duplication. [**jscpd**](https://github.com/kucherenko/jscpd) (`.jscpd.json`) is kept alongside purely for its browsable HTML duplication report.

The CI `code-audit` job **posts a sticky pull-request comment** — a whole-repo health snapshot (dead code + complexity from fallow, duplication from jscpd) updated in place on each push — and then **enforces a baseline ratchet** (see below). The separate `fallow.yml` workflow adds **inline review comments** on changed lines; its own summary comment is disabled (`comment: false`) in favour of the rendered one.

```bash
yarn audit:code   # fallow audit (changed files) + jscpd
yarn deadcode     # fallow dead-code + architecture — unused files, exports, types, deps; import cycles
yarn health       # fallow health — complexity / CRAP / maintainability
yarn dupes        # jscpd — writes reports/jscpd/html/
```

- The PR comment is rendered by `scripts/audit-summary.cjs` from the JSON reports under `reports/`.
- To keep a knowingly-"unused" symbol, add a `// fallow-ignore-*` suppression comment or extend `.fallowrc.json` rather than leaving it as noise.

### The audit ratchet (this gate blocks merges)

`code-audit` is a **required status check** on PRs to `main`. After posting the snapshot, its final step runs [`scripts/audit-gate.cjs`](scripts/audit-gate.cjs), which **fails the build** if either:

1. **Any of the eight zeroable dead-code categories is above 0** — `unused_files`, `unused_exports`, `unused_types`, `unused_class_members`, `duplicate_exports`, `unused_dependencies`, `unlisted_dependencies`, `circular_dependencies`. The fallow-audit remediation cluster drove all eight to 0; this holds the line.
2. **Total jscpd duplication rises above the ceiling (4.0%).** `DUP_CEILING` in `scripts/audit-gate.cjs` is the single source of truth — ratchet it **down** as duplication drops, never up.

What the ratchet does **not** do:

- **Complexity never blocks.** The CRAP / cyclomatic backlog is large and out of scope; complexity stays visible-but-advisory in the snapshot and in `fallow health`.
- It does not gate the non-zeroable dead-code categories (`unused_enum_members`, `unresolved_imports`, `private_type_leaks`) — those are reported, not enforced.

If a PR trips the ratchet, fix the finding (preferred), add a scoped `// fallow-ignore-*` suppression for a deliberate keep, or — only for an intentional ceiling change — adjust `DUP_CEILING` downward with justification. A complementary gate in `fallow.yml` blocks *new* dead code introduced by the PR (`findings-gate: true`, diff-scoped) and only warns on new duplication and complexity; the `code-audit` ratchet additionally guards against whole-repo regressions.

### New findings become issues on `main`

The per-PR sticky comment is a leading indicator; it is overwritten on the next push and never becomes work. So a second path makes findings durable (cashflow issue #386): when a commit lands on `main`, [`.github/workflows/audit-issues.yml`](.github/workflows/audit-issues.yml) runs `fallow dead-code`, `fallow architecture` and [`scripts/audit-issues.cjs`](scripts/audit-issues.cjs), which **diffs the current findings against the committed baseline** at [`audit-baseline.json`](audit-baseline.json) and files **one `chore` issue per NEW finding** (labels `chore`, `code-audit`, `audit:dead-code`; body links the exact `file#Lline` via a commit-pinned blob URL).

- Findings already in `audit-baseline.json` are **not** re-filed — no spam on the first run, and no duplicate when the same finding persists across commits.
- After resolving a finding, drop its key from `audit-baseline.json` (or regenerate the whole file with `node scripts/audit-issues.cjs --baseline` after a clean audit) so the category stays honest.
- This is `main`-only by design — never on PRs — so reviewers see findings in the sticky comment first, and only merged regressions become tickets. Because cashflow auto-merges `feature`/`chore`-labeled work, a filed finding flows straight into the issue-worker loop.

Grafana **alerts** follow the same "signal → issue" pattern via [`.github/workflows/grafana-alert-to-issue.yml`](.github/workflows/grafana-alert-to-issue.yml); see [docs/observability.md › Alert routing](docs/observability.md#alert-routing-every-fire-becomes-a-github-issue).

## Project layout

| Path | Role |
|------|------|
| `backend/src/` | Express API, Sequelize models, CSV import |
| `backend/src/routeRegistry.ts` | Declarative ordered router-mount registry (mount order + auth boundary as data; locked by `backend/src/auth/appRouteOrder.test.ts`) |
| `backend/src/migrations/` | Sequelize migrations (JavaScript) |
| `backend/src/**/*.test.ts` | Colocated unit tests (beside the code). Integration tests in `backend/test/integration/`; migration tests in `backend/src/migrations/__tests__/` |
| `frontend/src/` | React UI |
| `shared/api-types.ts` | API DTO types shared with the frontend |

## Import upload rate limit

`POST /api/import/upload` is limited to **30 requests per minute per IP** (see [`backend/src/routes/importRateLimit.ts`](backend/src/routes/importRateLimit.ts)). In `NODE_ENV=test`, limiting is disabled so automated tests stay stable. Override with **`UPLOAD_RATE_LIMIT_MAX`** (integer) if needed.

## Git hooks

After `yarn install`, Husky runs `yarn prepare`. Staged `frontend/**/*.{ts,tsx}` files trigger **`yarn workspace frontend run lint`** on commit (via [lint-staged](https://github.com/lint-staged/lint-staged)). Don't bypass it with `--no-verify`.
