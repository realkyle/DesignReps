# API reference

Everything the DesignReps app can call on the backend, on one page. Each write has a full contract in this folder (request, response, errors, rules, test plan); this page is the index and the short form. The database behind it is described in [`supabase/SCHEMA.md`](../supabase/SCHEMA.md), and who may do what in [`supabase/SECURITY.md`](../supabase/SECURITY.md); the lesson JSON that the reads return is specified in [`content/README.md`](../content/README.md).

**Base URL:** `{SUPABASE_URL}`, the project URL. The app reads it from `EXPO_PUBLIC_SUPABASE_URL`.

| # | Call | Kind | Auth | Writes | Contract |
|---|---|---|---|---|---|
| 1 | `POST /functions/v1/complete-lesson` | Edge Function | Signed in | `progress`, `users`, `events` | [`complete-lesson.md`](complete-lesson.md) |
| 2 | `POST /functions/v1/delete-account` | Edge Function | Signed in | Deletes the account (cascades) | [`delete-account.md`](delete-account.md) |
| 3 | `POST /rest/v1/rpc/log_event` | Postgres function (RPC) | Signed in | `events` | [`log-event.md`](log-event.md) |
| 4 | `GET /rest/v1/tracks` | Table read | Signed in | none | [below](#4-7-table-reads) |
| 5 | `GET /rest/v1/lessons` | Table read | Signed in | none | [below](#4-7-table-reads) |
| 6 | `GET /rest/v1/users` | Table read | Signed in | none | [below](#4-7-table-reads) |
| 7 | `GET /rest/v1/progress` | Table read | Signed in | none | [below](#4-7-table-reads) |

Sign-up, sign-in and token refresh go to Supabase Auth (`/auth/v1/...`) through `supabase-js`; they are Supabase's API, not ours, so they aren't listed.

## Common rules

**Headers.** Every call sends `apikey: <publishable key>` and, when signed in, `Authorization: Bearer <access token>`. `supabase-js` adds both. The publishable key is the only key in the app; it identifies the project, not a user, and gives nothing beyond the `anon` role.

**Identity comes from the token, never the request.** The Edge Functions verify the token's signature and expiry, then use its user ID. The database calls (3-7) run as the `authenticated` role, and RLS and `log_event()` read the user from `auth.uid()`. No endpoint takes a user ID from the body or the URL.

**The client sends what the user did, never results.** `complete-lesson` takes answers, not a score or XP. Clients have no write access to any table ([`SECURITY.md`](../supabase/SECURITY.md)).

**Error shape (Edge Functions).** Every error from 1 and 2 uses one shape, so the app has one error handler:

```json
{ "error": { "code": "LESSON_LOCKED", "message": "Complete the previous lesson first.", "details": { "requiredLessonId": "…" } } }
```

`message` is safe to show the user; `details` is optional. Calls 3-7 go through Supabase's REST API (PostgREST) and use its error shape instead: `{ "code", "message", "details", "hint" }`, where `code` is the Postgres error code.

| HTTP | `code` | Returned by |
|---|---|---|
| `400` | `INVALID_REQUEST` | complete-lesson |
| `401` | `UNAUTHENTICATED` | complete-lesson, delete-account |
| `403` | `LESSON_LOCKED` | complete-lesson |
| `404` | `LESSON_NOT_FOUND` | complete-lesson |
| `405` | `METHOD_NOT_ALLOWED` | complete-lesson, delete-account |
| `500` | `INTERNAL_ERROR` | complete-lesson, delete-account |

## 1. `complete-lesson`

The only way to earn XP, extend a streak or unlock a lesson. The function verifies the token and the body's shape, then calls `complete_lesson()`, which grades and applies the game rules in one transaction.

```
POST /functions/v1/complete-lesson
{ "lessonId": "<uuid>", "answers": [{ "questionId": "q1", "choiceId": "b" }, …], "timezone": "America/Los_Angeles" }
```

- **200:** `{ lessonId, alreadyCompleted, score: { correct, total }, xpAwarded, totalXp, level: { current, leveledUp, nextLevelXp }, streak: { current, longest, extendedToday }, unlockedLessonId }`
- **Errors, in check order:** `401` token, `400` body shape, `404` lesson missing or unpublished, `400` answers don't fit the lesson, `403` previous lesson not done.
- **Rules:** 10 XP for a lesson, 25 for a scenario, 0 for a repeat; 5 levels at 0 / 20 / 40 / 70 / 100 XP; the streak follows the request's time zone; a double submission awards XP once.
- **Limits:** body 16 KB, 20 answers. **Performance target:** p95 under 1 s at up to 10 users at once (about 26 req/s ceiling on the current plan).
- Every response carries a `Server-Timing` header (`auth`, `db`, `total`).

## 2. `delete-account`

Permanently deletes the signed-in user (App Store requirement). No body; the account is always the token's.

```
POST /functions/v1/delete-account
```

- **204:** deleted. The foreign keys cascade from `auth.users` to `users`, `progress` and `events`. Shared content is untouched.
- **Errors:** `401`, `405`, `500`. The logs never record who was deleted.

## 3. `rpc/log_event`

Records a usage event for the metrics. A Postgres function exposed through the REST API (no Edge Function, so no cold start for a fire-and-forget call).

```
POST /rest/v1/rpc/log_event
{ "p_type": "app_opened" }
{ "p_type": "lesson_started", "p_lesson_id": "<uuid>" }
```

- **200 `true`:** logged. **200 `false`:** ignored, because the same event (type and lesson) was logged in the last 60 seconds.
- **Errors:** Postgres `42501` when not signed in; `22023` for any other type (completions are written only by `complete_lesson()`), `lesson_started` without a published lesson, or `app_opened` with a lesson.

## 4-7. Table reads

Plain `GET`s through the auto-generated REST API. No contract file: the only rule is RLS, and each policy is listed in [`SECURITY.md`](../supabase/SECURITY.md#policies). These are the exact queries the app makes (`src/lib/learning/LearningRepository.ts`):

| Call | Query | Returns (after RLS) |
|---|---|---|
| 4 | `GET /rest/v1/tracks?select=id,title&order=position&limit=1` | The first published track |
| 5 | `GET /rest/v1/lessons?select=id,slug,title,kind,position,track_id&order=position` | Published lessons in published tracks (the home path) |
| 5 | `GET /rest/v1/lessons?select=id,slug,title,kind,position,content&id=eq.<uuid>` | One lesson with its JSON content (the lesson player) |
| 6 | `GET /rest/v1/users?select=xp,streak_current,streak_longest,last_active_date` | The caller's own row, or nothing |
| 7 | `GET /rest/v1/progress?select=lesson_id` | The caller's own completions |

A table the caller can't see returns `200` with `[]`, not an error: RLS filters rows, it doesn't reject the query. `events` can't be read by clients at all. Writes (`POST`, `PATCH`, `DELETE`) to any table are refused or change nothing.
