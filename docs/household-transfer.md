# Move to Household

In Next Actions, choose **Move to Household** on a task in List or Scheduler. Review the title, notes and reminder, then confirm the move. To include other tasks, expand **Add more tasks** in the dialog before confirming. Open **Google account** in the same dialog to reconnect or sign out.

## Release status

The backend is deployed. Google sign-in and discovery of the existing Household list have been verified in production. Live transfers, Android notifications and MacroDroid announcements still need device checks.

## Integration choice

Google's Tasks MCP `create_task` accepts a scheduled date, exact local time and IANA timezone; its documentation states that a dated and timed task generates a notification. This implementation sends `Europe/Malta` and verifies the returned schedule without falling back to date-only REST behavior. It rejects skipped or repeated clock-change times instead of guessing an instant. [Google create_task reference](https://developers.google.com/workspace/tasks/reference/mcp/tools_list/create_task)

The deployed Supabase function is the MCP client. It makes authenticated, stateless HTTP requests directly to Google. No Codex session, model subscription, desktop connector or scheduled automation is needed for ordinary transfers. Google's approval forms are returned to the app with their offered choices; consent is never selected automatically. Unsupported forms fail closed. [Google approval protocol](https://developers.google.com/workspace/guides/mcp-elicitation)

The app's existing person selector is local browser state, not an authenticated user identity. Existing Calendar authorization uses a different shared-secret flow. Household therefore has a separate Google connection, an exact email allowlist, a pinned Google account subject and revocable browser sessions. Calendar credentials and integrations are unchanged.

## Owner setup: Google Cloud

1. Sign in to [Google Cloud Console](https://console.cloud.google.com/) with the account that owns the existing **Household** list. Use a dedicated project for this integration to isolate its permissions from Calendar.
2. Follow [Google's personal-mode setup](https://developers.google.com/workspace/tasks/guides/configure-mcp-server#quick-setup-for-personal-use), or configure a project manually. Enable **Tasks MCP API** (`tasksmcp.googleapis.com`) in that same project.
3. Create a **Web application** OAuth client named **Mental Load Household**. Select **Use this client for an AI-powered agent**.
4. Add this exact authorized redirect URI:

   ```text
   https://mental-load.app/?household_oauth=1
   ```

5. Keep the client ID and client secret securely. For manual consent configuration, allow `openid`, `email` and `https://www.googleapis.com/auth/tasks`. The app requests only these scopes. Personal mode is suitable for the single owning account; do not broaden access to other accounts.

These requirements come from [Google's Tasks MCP setup guide](https://developers.google.com/workspace/tasks/guides/configure-mcp-server). The AI-agent checkbox is required for this API even though transfers are deterministic code.

The app requests offline access and refreshes access tokens on the server. An external OAuth application left in Testing can have short-lived refresh grants; use personal mode for this personal integration or finish the appropriate Google publishing process. Reconnect if Google expires or revokes the grant. [Google OAuth guidance](https://developers.google.com/identity/protocols/oauth2/web-server)

## Server secrets

In [Supabase → home-base → Edge Functions → Secrets](https://supabase.com/dashboard/project/qvibdnrfywisvfsqgqux/functions/secrets), add:

| Secret | Value |
| --- | --- |
| `HOUSEHOLD_GOOGLE_CLIENT_ID` | The new web client ID |
| `HOUSEHOLD_GOOGLE_CLIENT_SECRET` | Its client secret |
| `HOUSEHOLD_GOOGLE_EMAIL` | Exact email of the Google account owning Household |
| `HOUSEHOLD_TOKEN_KEY` | A new base64-encoded 32-byte random key |
| `HOUSEHOLD_APP_ORIGIN` | `https://mental-load.app` (also the default) |

Generate the encryption key locally with `openssl rand -base64 32`. Save it securely and paste it into Supabase Secrets. Do not put credentials in the frontend, GitHub, a PR description or chat. `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are supplied by the Edge runtime; the latter must remain server-only.

For CLI setup, place values in an uncommitted `.env.household.local` file with permissions `600`, then use Supabase CLI 3.6.0:

```sh
supabase secrets set --remote=qvibdnrfywisvfsqgqux --env-file .env.household.local
```

The new refresh token and OAuth PKCE verifier are encrypted with AES-256-GCM. Only a hash of the app session token is stored in the database. Browser sessions expire after 30 days; Sign out revokes the current browser session. It does not revoke unrelated Google integrations. Reconnect renews the Household authorization.

## Deployment order

1. Review and test `supabase/migrations/20261213073113_move_to_household.sql` against a staging copy containing the current `next_actions` table. The included database suite executes the actual migration on isolated PostgreSQL with the inspected production table shape and browser roles.
2. Apply **only this migration** to the intended production database after review, using the Supabase SQL editor or the project's migration workflow. Do not blindly push every old repository migration: the repository does not contain a complete database baseline. Confirm the private schema, RLS, RPC grants and guard trigger exist.
3. Set the secrets above and deploy only the new function from the repository root:

   ```sh
   supabase functions deploy household-transfer --remote=qvibdnrfywisvfsqgqux --no-verify-jwt --use-api
   ```

   `--no-verify-jwt` is required because the browser sends this feature's opaque session, not a Supabase Auth JWT. The handler itself checks the request origin, browser-bound OAuth challenge, verified Google identity and server-side session for every protected action. Do not disable checks on other functions.
4. Merge the reviewed frontend PR into `main`. The existing GitHub Pages workflow builds and publishes the main app. That workflow does **not** deploy Supabase functions or SQL migrations.
5. In **Next Actions**, choose **Move to Household** on a task, then **Connect Household** if prompted. Sign in as the configured owner, approve Tasks access, and respond to any Google approval prompt in the app. The app finds exactly one existing Household list and stores its MCP identifier. Zero or multiple matches produce an error. Signing in does not create a list or move a task.
6. Run the live acceptance checks below before relying on spoken reminders. If necessary, keep the PR unmerged and perform the same checks from a controlled preview with the correct OAuth redirect/origin configuration.

## Transfer behavior and recovery

Each source task has one durable receipt and a database lease. The source remains active until `get_task` verifies the destination, title, notes, marker and exact schedule. Finalizing then atomically changes the receipt to `transferred` and removes the active `next_actions` row. It never writes `done=true` or completion history. All existing views, counts and rundowns that read `next_actions` consequently stop seeing that row.

A short transfer UUID marker is appended to the Google task's notes. It is necessary to recover when Google creates the task but its response is lost. After successful transfer the local receipt keeps identifiers, hashes, state and timestamps; task title, notes, schedule, approval data and recovery results are cleared. No completion polling or synchronization follows.

| Situation | App behavior / next step |
| --- | --- |
| Double click or another device submits the same source | One receipt and one active lease; the second caller checks the existing transfer. |
| Google explicitly rejects creation | Original remains; correct the issue and use **Retry task transfer**. |
| Google result is ambiguous | **Check task transfer** scans all pages, including completed/deleted tasks, for the receipt marker. It never blindly creates again. |
| Creation succeeds but storage fails | Check again; the existing Google task is verified and finalization is retried. |
| A Google approval is pending | Reopen the task; the saved review and approval choices resume. |
| Bulk transfer partially fails | Successful tasks leave the app; failed tasks remain, each with its own status and recovery control. |
| Access expired or was revoked | Open the task's transfer dialog, use **Google account → Reconnect** or **Connect Household**, sign in as the same owner, then check the existing receipt. |
| No match after an ambiguous request | Original stays active. Do not reset/delete the receipt to force another create. Inspect Google first; this exceptional case requires operator review. |
| Google task changed/deleted before verification | Original stays active. Review that task manually; the app will not guess or silently discard data. |

Pending ambiguous transfers are protected against edits, deletion and completion so the original cannot change while reconciliation is unresolved. A definite denial releases that restriction. Other tasks remain usable.

The database guard also blocks recreation by original source ID or normalized original title plus original due date. It covers the inspected email/screenshot insert paths and Christmas restore/sync paths, including writes with the service role. Existing automations continue reading the active table. A future occurrence should have its own date or distinct title. An identical undated title is deliberately treated as the same responsibility; paraphrased titles with new identifiers cannot be recognized semantically. Investigate such automation behavior instead of removing transfer receipts.

The app's pre-existing broad access to other public tables is outside this feature. The new private schema and server RPC are not accessible to anonymous or authenticated browser roles. The main app still needs its own separate authentication-hardening project if used beyond the current personal setup.

For operational inspection, query only receipt metadata, never token tables or approval payloads in logs:

```sql
select id, source_id, state, remote_id, created_at, updated_at, transferred_at, error
from household_private.transfers
order by created_at desc;
```

To roll back the UI/function, retain the private receipts and guard trigger. Removing them would erase duplicate protection. Never recreate successfully transferred tasks as part of rollback. Changing the encryption key requires reconnecting the same Google account; keep the old key until the replacement connection works.

## Validation

Run from the repository root with Node 24 and Deno 2.9:

```sh
CI=true npm test -- --watchAll=false --runInBand
deno test supabase/functions/household-transfer
deno check supabase/functions/household-transfer/index.ts
npm ci --prefix supabase/tests
npm test --prefix supabase/tests
CI=false npm run build
```

The database tests use PGlite's PostgreSQL engine, not a live Supabase project. HTTP tests simulate Google's documented responses. They do not prove account-specific API access or notification delivery. Browser review used simulated data at 390×844 and 1280×800; both the existing Next Actions screen and transfer dialog fit without horizontal overflow.

## Live acceptance checks still required

Use clearly named disposable test tasks after the account is connected:

1. Move an unscheduled task; confirm one task in the existing Household list and no active Mental Load row.
2. Move a date-only task; confirm the selected date and no invented exact reminder time.
3. Move a task scheduled at least five minutes ahead in Malta time. Confirm its date and exact time in Google Tasks on the tablet.
4. Wait for the tablet notification. Verify the unchanged MacroDroid macro reads it aloud twice. A correct API response alone does not establish this.
5. Check Today, Next Actions, overdue/count displays and the next daily rundown; the transferred test task must be absent.
6. Complete that Google task. Confirm no further Mental Load action is needed.
7. Exercise revoked access, interrupted response and partial bulk failure in staging. Originals must remain for failures, and retry/reconciliation must not create duplicates.

Local automated coverage includes unscheduled/date/timed transfers, both Malta DST transitions, correct-list verification, permissions, OAuth account mismatch, encrypted storage, repeated submissions, source edits, concurrent reviews, finalization rollback, paginated recovery, approval continuation, partial bulk failure and delayed completion after a transfer.
