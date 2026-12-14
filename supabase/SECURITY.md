# Row Level Security and access summary

Who can read and write each table, and who can call each database function, as the migrations in [`migrations/`](migrations/) set it up. Table and column details are in [`SCHEMA.md`](SCHEMA.md).

**The rule in one line:** signed-in users can **read** published content and their own rows; **no client can write any table directly**. Every write goes through a server function that takes the user from the verified token, never from the request.

Kept in sync by `scripts/schema/__tests__/schemaDocs.test.ts`: it fails if a table, policy, function, grant, revoke or security mode in the migrations is missing or different here, and if a migration turns RLS off or uses a statement it can't read. Policy conditions are copied by hand. What the rules actually *do* is proven by the pgTAP tests listed [at the end](#tests-that-prove-it).

## The roles

Supabase maps every request to one Postgres role. RLS policies and grants are written against these roles.

| Role | Who | How it gets that role |
|---|---|---|
| `anon` | A signed-out app | Requests with only the publishable key, the one key shipped in the app |
| `authenticated` | A signed-in app user | Requests with the user's access token (a JWT). Policies identify the user with `auth.uid()`, which reads the token's verified `sub` claim |
| `service_role` | Our Edge Functions only | The secret key, kept in Supabase's function secrets and never sent to the app. **Bypasses RLS** |

## Access matrix

RLS is enabled on all 5 tables in the first migration, before any policy existed, so every table started as "deny all" for `anon` and `authenticated`. Only `select` policies have been added since.

| Table | `anon` | `authenticated`: select | `authenticated`: insert / update / delete | Written by |
|---|---|---|---|---|
| `tracks` | none | Published tracks | Denied | Migrations and the seed (`npm run seed:push`) |
| `lessons` | none | Published lessons in published tracks | Denied | Migrations and the seed |
| `users` | none | Own row only | Denied | `handle_new_auth_user()` trigger at sign-up; `complete_lesson()` afterwards |
| `progress` | none | Own rows only | Denied | `complete_lesson()` |
| `events` | none | None (not even their own) | Denied | `complete_lesson()` (completions) and `log_event()` (app_opened, lesson_started) |

**Why the table grants don't matter here.** Supabase grants `select`, `insert`, `update` and `delete` on `public` tables to `anon` and `authenticated` by default (a Supabase platform setting, not in our migrations), so the REST API can reach them. RLS sits on top: with RLS on, a row is visible or writable only if a policy allows it. No policy means no rows, whatever the grant says. So in practice:

- a client `select` on a table it has no policy for returns an empty list, not an error;
- a client `update` or `delete` matches 0 rows and changes nothing;
- a client `insert` fails with `42501` (row violates the row-level security policy).

## Policies

All 4 policies are in `20261101194706_read_policies.sql`. They are permissive `select` policies for `authenticated` only.

| Table | Policy | Allows a row when |
|---|---|---|
| `tracks` | "Signed-in users can read published tracks" | `is_published` |
| `lessons` | "Signed-in users can read published lessons in published tracks" | `is_published and exists (select 1 from public.tracks t where t.id = track_id and t.is_published)` |
| `users` | "Users can read their own profile" | `id = (select auth.uid())` |
| `progress` | "Users can read their own progress" | `user_id = (select auth.uid())` |

Design notes:

- **`(select auth.uid())`, not `auth.uid()`.** Wrapped in a subquery, Postgres evaluates it once per query instead of once per row (Supabase's RLS performance advice).
- **A lesson needs its track published too.** Unpublishing a track hides all its lessons in one change.
- **`lessons.content` includes each question's correct answer.** The app needs it to show feedback right after each answer. That's acceptable because the server re-grades every submission in `complete_lesson()`, and the score shown never changes the XP awarded.
- **`events` has no read policy.** The app never needs to read events back, and metrics are read with the dashboard (as the `postgres` role), so there is nothing to allow.
- **No write policies at all.** Instead of an `insert` policy on `events` or an `update` policy on `users`, writes go through functions. A policy can say *which rows* a user may write, but not *which values*; a function can check the event type, use the server's clock, rate-limit, and compute XP itself.

## Function grants

By default Postgres lets every role (`public`) execute a new function. Each function that matters revokes that.

| Function | Executable by | Security | Why |
|---|---|---|---|
| `complete_lesson(uuid, uuid, jsonb, text)` | `service_role` only (revoked from `public`, `anon`, `authenticated`) | invoker | It takes the user ID as a parameter, so a client calling it directly could act as someone else. Only the `complete-lesson` Edge Function calls it, with the user ID from the verified token. `service_role` bypasses RLS, so no `security definer` is needed |
| `log_event(text, uuid)` | `authenticated` (revoked from `public`, `anon`) | definer | Clients call it directly through `rpc/log_event`. It runs as its owner to insert into `events`, and protects itself: the user is always `auth.uid()`, it accepts only the 2 app event types, and it ignores repeats within 60 seconds |
| `handle_new_auth_user()` | Nobody directly (revoked from `public`, `anon`, `authenticated`) | definer | Only the `on_auth_user_created` trigger runs it. Definer because the signing-up user can't insert into `public.users` |
| `set_updated_at()` | Default (`public`) | invoker | A trigger function: called directly it fails ("trigger functions can only be called as triggers"), and as invoker it has no rights the caller doesn't have |

Every function sets `search_path = ''` and schema-qualifies every name, so a `security definer` function can't be tricked into using a look-alike table or function from another schema.

## Writes that bypass RLS, and how they're kept safe

| Path | Runs as | Safeguard |
|---|---|---|
| `complete-lesson` Edge Function to `complete_lesson()` | `service_role` | The function verifies the access token first and passes the user ID from the token. It validates the body's shape before calling. The database function locks the user's row, so concurrent submissions run one after the other and XP is awarded at most once |
| `delete-account` Edge Function to Auth admin `deleteUser` | `service_role` | The user to delete comes only from the verified token; the body is ignored. The foreign keys cascade from `auth.users` to `users`, `progress` and `events` |
| `log_event()` | Function owner (`security definer`) | The checks listed under [Function grants](#function-grants) |
| Sign-up trigger | Function owner (`security definer`) | Inserts only the new user's own ID, with all game state at its defaults |

The app itself refuses to start if a `secret` or `service_role` key is configured, so the bypass key can't end up in a release build by mistake.

## Tests that prove it

| File | Proves |
|---|---|
| `supabase/tests/database/rls.test.sql` (17) | User A sees only their own `users` and `progress` rows; published tracks and lessons only (not drafts, not lessons in a hidden track); no events; can't update their XP or progress, delete progress, insert progress or events, or call `complete_lesson()` as user B; `anon` sees no lessons |
| `supabase/tests/database/log_event.test.sql` (16) | `authenticated` can execute `log_event`, `anon` can't; only the 2 app types; the user comes from the token; the 60-second rate limit |
| `supabase/tests/database/account_deletion.test.sql` (7) | The sign-up trigger creates the profile; deleting the auth account removes the profile, progress and events, and leaves other users and shared content alone |
| `supabase/tests/database/complete_lesson.test.sql` (68) | Grading, game rules and the contract's error cases |
| `supabase/tests/concurrency/double-submit.sh` | Two sessions submitting the same lesson at once award XP once |

Run them with `npx supabase start`, then `npm run test:db` and `npm run test:db:concurrency`.
