# Поршик: дневник роста и питания

> **AI coding default (D-053, 2026-10-16):** **Copilot and Codex both use GPT-6 Luna / native MAX** unless the owner explicitly specifies a different model/effort for that task. **No automatic Sol/high, Sonnet, GPT-5.6, or weaker-effort fallback.** Agent instructions: [AGENTS.md](AGENTS.md); [canonical shared model policy](https://github.com/evgenydrumachik-commits/Home/blob/main/policies/models-and-routing.md); consult Hermes Global only for Hermes-owned route or runtime mechanics.

> **OneDrive:** ChatGPT can use the existing Hermes Mac Bridge/rclone on `hermes` to read and, with explicit exact-file authorization, create or recycle-bin-delete personal OneDrive files (no bulk/sync/purge). [shared permissions](https://github.com/evgenydrumachik-commits/Home/blob/main/policies/risk-and-permissions.md) and [Hermes route mechanics](https://github.com/evgenydrumachik-commits/Hermes-Infra/blob/main/GLOBAL_ENGINEERING_POLICY.md).

Поршик is a small bilingual (Russian/English) web diary for tracking a Pembroke Welsh Corgi's growth and daily feeding. The dashboard combines weight measurements, actual meals, and the current BARF feeding target on one timeline.

The application is public for reading. Authorized users can add and edit records, update the dog profile and feeding settings, and manage backups.

## Features

- Dashboard with latest weight, 30-day weight change, and current recommended portion.
- Combined growth and feeding chart with separate weight and meal series.
- Automatic age, daily target, per-meal target, and effective-dated planned meal count calculations.
- An editable dated feeding-target timeline with smooth daily interpolation through the stable adult target.
- Manual switches between two and three meals per day, with a saved effective date and an option to return to the age-based plan.
- A compact comparison chart showing planned and actual intake as percentages of body weight; today's incomplete intake is excluded from the actual trend.
- Weight and meal entry forms with duplicate-date comparison before replacement.
- Full history page with inline editing, derived totals, deviation from target, and mobile-friendly records.
- Automatic snapshots after changes, downloadable JSON backups, and restore points.
- Google sign-in for write access and an admin page for managing allowed email addresses.
- Light/dark theme and Russian/English interface switch.

> Feeding calculations are informational guidance based on the breeder's recommendations. Adjust portions for body condition, activity, stool, and weight trends, and consult a veterinarian when needed.

## Pages and routes

| Route | Purpose |
| --- | --- |
| `/` | Dashboard with the current overview and charts |
| `/history` | Detailed chart, editable history table, and backups |
| `/admin` | Manage authorized users; requires administrator access |
| `/api/weights` | Read and write daily weight and meal records |
| `/api/profile` | Read and update the dog profile and feeding settings |
| `/api/auth/*` | Google session status, verification, and logout |

## Feeding model

The default profile is defined in `assets/domain.mjs` and can be overridden by persisted profile settings:

- Birth date: `2026-02-28`
- Time zone: `Europe/Berlin`
- Before the custom timeline: `8%` of current weight
- `2026-07-01`: `6.0%`
- `2026-07-22`: `5.4%`
- Stable adult target from `2026-10-28`: `3.0%`
- The target percentage is interpolated linearly between dated control points
- Adult meal phase: eight calendar months, beginning `2026-10-28`; meal count transitions on `2026-09-30`
- Age-based planned meals: three before the transition, two from the transition start
- A manual two- or three-meal choice takes priority from its effective date until the next manual change or an explicit return to the age-based plan
- The daily target stays unchanged when meal count changes; only the recommended per-meal amount is recalculated

Actual intake counts only meals with grams; meals marked as skipped are retained as `Не ел` / `Skipped` and do not contribute to the daily total.

## Requirements

- Node.js 20 or newer
- npm

Install dependencies with:

```bash
npm install
```

## Local development

Run the automated tests:

```bash
npm test
```

Start the local static server and API with editing enabled:

```bash
DEV_AUTH=1 node tests/dev-server.mjs
```

Open <http://127.0.0.1:4173>. The local server treats the local test account as an administrator and stores its own persistent development state in `.local-data/dev-state.json`. That ignored file survives code updates and server restarts but is never used directly by production, which uses Neon Postgres. Set `DEV_DATA_PATH=/tmp/porschik-test.json` when a disposable isolated dataset is needed for automated checks.

The downloadable full backup uses schema version 5 and contains all portable application data: diary records, the profile photo, feeding targets, dated meal-count changes, legacy expenses, and structured orders. Schema version 4 backups remain readable, but they do not restore structured-order import history. Authentication sessions, access-control users, audit events, and internal database restore points are intentionally excluded.

To serve the public read-only experience instead:

```bash
node tests/dev-server.mjs
```

The source is plain HTML, CSS, and JavaScript modules; no frontend build step is required.

## Production storage and authentication

The production API uses Neon Postgres for records, profile data, avatars, expenses, user access, remembered sessions, snapshots, daily backups, and audit events. It has no Vercel Blob runtime dependency. Without a database URL, the API falls back to bundled seed records for reads and rejects writes.

Set these environment variables in the deployment environment:

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` or `POSTGRES_URL` | Yes for persistence | Neon Postgres connection string; the Vercel Marketplace integration supplies this automatically |
| `GOOGLE_CLIENT_ID` | Yes for Google login | Google OAuth client ID used to validate ID tokens |
| `ADMIN_GOOGLE_EMAIL` | Recommended | Primary administrator email; defaults to the repository owner's configured fallback |

Google sign-in verifies the token issuer, audience when `GOOGLE_CLIENT_ID` is set, email verification status, and whether the email is allowed. The administrator email is always allowed; additional addresses are stored in Postgres and managed from `/admin`. Selecting “Remember me” creates a long-lived, device-specific session whose SHA-256 token hash is stored in Postgres; it remains valid until the user signs out, browser data is cleared, or that email loses access.

### Postgres data layout

The schema is defined in `db/schema.sql`:

- `porschik_state` for the current diary, profile, and legacy expenses
- `porschik_backups` for immutable snapshots and daily restore points
- `porschik_expense_snapshots` for expense history
- `porschik_orders` and `porschik_order_items` for structured EUR food orders and deduplication keys
- `porschik_mcp_operations` for idempotent MCP write operations
- `porschik_system_flags` for persistent restore safeguards such as the v4 import reconciliation hold
- `porschik_audit` for change events
- `porschik_users` for additional allowed email addresses
- `porschik_sessions` for hashed remembered-session tokens

### Closed MCP endpoint and companion skill

The repository exposes a stateless Streamable HTTP MCP endpoint at `/api/mcp` and OAuth 2.1 Protected Resource Metadata at `/.well-known/oauth-protected-resource` (and `/.well-known/oauth-protected-resource/api/mcp`).

- **Auth**: Closed OAuth 2.1 Bearer tokens only (`MCP_OAUTH_ISSUER`, `MCP_OAUTH_AUDIENCE`, `MCP_OAUTH_AUTHORIZATION_SERVERS`, `MCP_OAUTH_JWKS_URI` or `MCP_OAUTH_PUBLIC_KEY_PEM` or `MCP_OAUTH_INTROSPECTION_URL`, `MCP_ALLOWED_SUBJECTS`, `MCP_IMPORTER_SUBJECTS`). Browser Google cookies are never accepted.
- **Tools**: `get_feeding_summary` (`feeding:read`), `get_expense_summary` (`expenses:read`), `read_barf_data` (`feeding:read` / `expenses:read`), `write_diary_entry` (`diary:write`), `record_expense_order` (`orders:write` or `barfexpress:import`).
- **Auto-import**: Disabled by default (`BARFEXPRESS_AUTO_IMPORT_ENABLED=false`). When disabled, `barfexpress:import` commit requests return `needs_review` without writing.
- **Companion skill**: [`skills/porshik-barf/SKILL.md`](skills/porshik-barf/SKILL.md) provides thin workflow guidance for agents using the MCP tools.
- **Backups**: Full backup export uses schema v5 (including structured orders and deduplication keys, without email bodies) while remaining compatible with schema v4 backups.

To initialize the schema and import local development data, run `npm run migrate:neon` with `DATABASE_URL` or `POSTGRES_URL` set. The import is idempotent for its initial restore points. Automatic snapshots, daily backups, restore, expense history, audit events, profile image upload, and remembered sessions remain available.

## Deployment

### Vercel

The repository includes `vercel.json` with clean URLs enabled. Import the repository into Vercel, configure Google authentication, connect a Neon database through the Vercel Marketplace, run the migration, and deploy. The serverless functions in `api/` are discovered automatically.

For reusable pre-release Neon backups and schema migrations, set `DATABASE_URL` or `POSTGRES_URL` in the deployment shell and run:

```bash
npm run db:backup
npm run db:migrate
```

The backup is a portable schema-v5 JSON file written with mode `0600`; the migration applies additive DDL transactionally and verifies the required tables. Use `npm run db:migrate -- --dry-run` to review table and index statement counts without executing them.

Before deploying, run:

```bash
npm test
```

Then verify `/`, `/history`, Google sign-in, a write operation, backup download, and restore in the deployed environment.

### Azure Static Web Apps

`staticwebapp.config.json` is included for an Azure Static Web Apps deployment protected by the `fo_operations_users` role. That configuration redirects unauthenticated visitors to the platform's Entra login and rewrites forbidden requests to `/403.html`. The API implementation in this repository uses Neon Postgres and Vercel-style serverless functions, so an Azure deployment also needs compatible API hosting and a reachable Postgres database.

## Project structure

```text
index.html                 Dashboard
history.html               Detailed history and backups
admin.html                 Access-management page
assets/app.mjs             UI state, charts, forms, auth, and translations
assets/domain.mjs          Feeding and date calculations
assets/app.css             Shared responsive styles
api/                       Serverless API handlers and storage helpers
tests/                     Node test suite and local development server
staticwebapp.config.json   Azure Static Web Apps routing/auth configuration
vercel.json                Vercel URL configuration
```

## Testing

The test suite is run with Node's built-in test runner:

```bash
npm test
```

It covers dated target interpolation, feeding phase boundaries, calendar-based age calculations, recommendations, actual intake percentages, skipped meals, daily intake differences, weight-only history behavior, record normalization, profile validation, and API behavior. Browser smoke coverage is available in `tests/browser-smoke.mjs` and expects the local server to be running.

## License

No license has been declared for this project.
