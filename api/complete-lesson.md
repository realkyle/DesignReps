# API Contract: `complete-lesson`

| | |
|---|---|
| **Status** | v1, approved Oct 18, 2026; v1.1, Nov 29, 2026 (the ID format is a shape rule; see [Errors](#errors)); v1.2, Dec 2, 2026 (per-step timing in the log line and a `Server-Timing` response header; see [Logging and timing](#logging-and-timing)); v1.3, Dec 13, 2026 (the 1 s target is stated for realistic load, and the ~26 req/s ceiling on the Nano plan is a known limit; see [Performance target](#performance-target)). The implementation must follow this document; change the contract first, then the code. |
| **Type** | Supabase Edge Function (TypeScript / Deno) |
| **Endpoint** | `POST {SUPABASE_URL}/functions/v1/complete-lesson` |
| **Auth** | Signed-in user (Supabase Auth access token) |

## Purpose

This is the **only** way a user earns XP, extends a streak or unlocks a lesson. The app submits the user's answers. The server grades them, applies the game rules and returns the new state. Clients can never write XP, level, streak or progress directly: Row Level Security makes those columns read-only for users (see [Security](#security)).

---

## Request

### Headers

| Header | Required | Value |
|---|---|---|
| `Authorization` | Yes | `Bearer <access_token>` of the signed-in user |
| `apikey` | Yes | The project's publishable key |
| `Content-Type` | Yes | `application/json` |

`supabase.functions.invoke("complete-lesson", { body })` sets all three automatically.

### Body

```json
{
  "lessonId": "6f1c2a9e-3b7d-4c55-9a10-2f8e4d1b7c33",
  "answers": [
    { "questionId": "q1", "choiceId": "b" },
    { "questionId": "q2", "choiceId": "a" },
    { "questionId": "q3", "choiceId": "d" },
    { "questionId": "q4", "choiceId": "c" },
    { "questionId": "q5", "choiceId": "a" }
  ],
  "timezone": "America/Los_Angeles"
}
```

| Field | Type | Required | Rules |
|---|---|---|---|
| `lessonId` | string (UUID) | Yes | Must be an existing, published lesson or scenario. |
| `answers` | array | Yes | Exactly one entry per question in the lesson, with no duplicates and no unknown IDs. Scenarios use the same shape: one entry per guided step. |
| `answers[].questionId` | string | Yes | A question ID from the lesson's JSON content. IDs use the content format's ID rule: 1-32 characters of `a-z`, `0-9` or `-` (`content/README.md`). |
| `answers[].choiceId` | string | Yes | A choice ID belonging to that question. Same ID rule. |
| `timezone` | string | No | An IANA time zone name, used to decide what "today" means for the streak. Defaults to `UTC`; invalid names are rejected. |

The client does **not** send a score or XP. Grading happens on the server, against the lesson content stored in the database.

### TypeScript types

```ts
interface CompleteLessonRequest {
  lessonId: string;
  answers: { questionId: string; choiceId: string }[];
  timezone?: string;
}
```

---

## Response: `200 OK`

```json
{
  "lessonId": "6f1c2a9e-3b7d-4c55-9a10-2f8e4d1b7c33",
  "alreadyCompleted": false,
  "score": { "correct": 4, "total": 5 },
  "xpAwarded": 10,
  "totalXp": 30,
  "level": { "current": 2, "leveledUp": true, "nextLevelXp": 40 },
  "streak": { "current": 3, "longest": 5, "extendedToday": true },
  "unlockedLessonId": "0b9d7e21-5a4f-4e0c-8d3b-7a1f6c2e9d48"
}
```

| Field | Type | Meaning |
|---|---|---|
| `lessonId` | string | Echo of the request. |
| `alreadyCompleted` | boolean | `true` if the user had finished this lesson before. Repeats are allowed (practice) but award no XP. |
| `score` | `{ correct, total }` | Server-graded result. Shown to the user; it does **not** change the XP awarded. |
| `xpAwarded` | number | `10` for a lesson, `25` for a scenario, `0` for a repeat. |
| `totalXp` | number | The user's XP after this request. |
| `level.current` | 1–5 | Level after this request. |
| `level.leveledUp` | boolean | `true` if this request moved the user up a level. |
| `level.nextLevelXp` | number \| null | Total XP needed for the next level; `null` at level 5. |
| `streak.current` | number | Consecutive days with at least one completion, including today. |
| `streak.longest` | number | Best streak ever. |
| `streak.extendedToday` | boolean | `true` if this request was the first completion of the day, so the streak changed. |
| `unlockedLessonId` | string \| null | The next lesson, if this request unlocked it; otherwise `null`. |

```ts
interface CompleteLessonResponse {
  lessonId: string;
  alreadyCompleted: boolean;
  score: { correct: number; total: number };
  xpAwarded: number;
  totalXp: number;
  level: { current: 1 | 2 | 3 | 4 | 5; leveledUp: boolean; nextLevelXp: number | null };
  streak: { current: number; longest: number; extendedToday: boolean };
  unlockedLessonId: string | null;
}
```

---

## Errors

Every error uses the same shape, so the app needs one error handler:

```json
{ "error": { "code": "LESSON_LOCKED", "message": "Complete the previous lesson first." } }
```

```ts
interface ApiError {
  error: { code: ErrorCode; message: string; details?: Record<string, unknown> };
}
```

`message` is safe to show to the user. `details` is optional debugging context, such as which field failed validation.

### The 4 contract error cases

| # | HTTP | `code` | When | Example `details` |
|---|---|---|---|---|
| 1 | `401` | `UNAUTHENTICATED` | Missing, malformed or expired access token | none |
| 2 | `400` | `INVALID_REQUEST` | Body isn't valid JSON, or fails a [body rule](#body): bad UUID, missing or duplicate answers, unknown question or choice ID, invalid time zone | `{ "field": "answers[2].choiceId", "reason": "unknown choice" }` |
| 3 | `404` | `LESSON_NOT_FOUND` | `lessonId` doesn't exist or isn't published | `{ "lessonId": "…" }` |
| 4 | `403` | `LESSON_LOCKED` | The lesson exists, but the user hasn't completed the lesson before it in the track | `{ "requiredLessonId": "…" }` |

### Platform errors (not part of the 4)

| HTTP | `code` | When |
|---|---|---|
| `405` | `METHOD_NOT_ALLOWED` | Any method other than `POST` (`OPTIONS` is answered for CORS) |
| `500` | `INTERNAL_ERROR` | An unexpected failure. Nothing is written (the transaction rolls back) and the error is logged server-side (only its `name`, `code` and `message`; see `supabase/functions/_shared/http/RequestLog.ts`). The message never includes internal details. |

**Check order:** auth → body validation → lesson exists → lesson unlocked. The first failing check decides the error. For example, a malformed request from a signed-out user gets `401`.

Body validation happens in two parts. Shape rules (JSON, UUID, answer objects, the ID rule, duplicates, time zone) are checked first. An ID that breaks the ID rule can't belong to any lesson, so it fails here, before the lesson lookup: an unknown lesson with `questionId: "Q1"` gets `400` (`details.reason: "unknown question"`), not `404`. Rules that need the lesson's content (unknown question or choice, missing answer) can only be checked once the lesson is found, so they run after the `404` check and before the `403` check.

---

## Game rules

All values are constants in the function, so changing them is a single code change.

### XP
| Event | XP |
|---|---|
| First completion of a lesson | 10 |
| First completion of a scenario | 25 |
| Any repeat completion | 0 |

The MVP track has 8 lessons and 1 scenario, so a user can earn at most 8 × 10 + 25 = **105 XP**.

### Levels (fitted to the 105-XP MVP track)
| Level | Total XP needed |
|---|---|
| 1 | 0 |
| 2 | 20 (2 lessons) |
| 3 | 40 (4 lessons) |
| 4 | 70 (7 lessons) |
| 5 | 100 (the whole track, including the scenario) |

### Streak
Dates are calendar days in the request's `timezone`.

| User's last completion day | Effect on `streak.current` |
|---|---|
| Today | Unchanged (`extendedToday: false`) |
| Yesterday | +1 |
| Earlier, or never | Reset to 1 |

If "today" is *earlier* than the last completion day (the user moved west or changed time zone), it counts as **today**: the streak is unchanged and the stored day never moves backwards.

Any valid completion counts toward the streak, **including repeats**. Practicing an old lesson keeps a streak alive, as in Duolingo. `streak.longest` = max(`longest`, `current`).

### Unlocking
- Lessons are ordered within a track (`lessons.position`). The first lesson in a track is always unlocked.
- Lesson *n* is unlocked once lesson *n − 1* is completed.
- `unlockedLessonId` is returned only on the **first** completion, and only if a next lesson exists.

---

## Implementation

| Part | Where | Does |
|---|---|---|
| Edge Function `complete-lesson` | `supabase/functions/complete-lesson/` | Verifies the access token, checks the body's shape, calls the database function with the user ID **from the token**, and maps error codes to HTTP statuses |
| Postgres function `complete_lesson(user_id, lesson_id, answers, timezone)` | `supabase/migrations/…_complete_lesson_function.sql` | Locks the user row, grades, applies the game rules and writes, all in one transaction. Executable by `service_role` only |

The game rules run inside the database, next to the data, so they share the transaction with the writes. Edge Functions are kept for work that needs outside services. The TypeScript engine in `supabase/functions/_shared/game/` is the reference version of the same rules.

## Side effects

The whole request runs as **one database transaction**: either everything below happens, or nothing does.

1. `progress`: insert `(user_id, lesson_id, score, completed_at)` on the first completion. On a repeat, update `last_completed_at` and `best_score` only.
2. `users`: update `xp`, `level`, `streak_current`, `streak_longest` and `last_active_date`.
3. `events`: insert one event of type `lesson_completed` or `scenario_completed`. Events record usage for the metrics (no answers, no personal data).

---

## Security

- **Identity comes from the token, never the body.** The user ID is taken from the verified access token, so one user can't submit on behalf of another.
- **Privileged writes.** The function writes with a server-only key that is stored in Supabase Edge Function secrets and never sent to the app. RLS denies client `INSERT`/`UPDATE` on `progress` and on the XP and streak columns of `users`.
- **No client-supplied scores.** XP depends on server-side lesson type and completion history, not on anything the client claims.
- **Duplicate and replay protection.** A unique constraint on `progress(user_id, lesson_id)` and row locking on the user row mean that two simultaneous submissions (a double tap, a retry, a replayed request) award XP **at most once**. Later submissions return `alreadyCompleted: true` and `xpAwarded: 0`.
- **Input limits.** The body is capped at 16 KB and `answers` at 20 entries, which is more than any lesson needs.

## Performance target

95% of requests finish in **under 1 second**, measured from Edge Function logs during user testing (plan metric 4).

*Scoped in v1.3 (Dec 13, 2026; fix option A, the work log's "Find the load bottleneck" entry).* The target applies at **realistic load**: up to 10 users completing lessons at the same time, checked with `npm run perf:load -- 10 30` against production. It is judged as the metric is worded: 95% of all requests in the run (cold start, burst and sustained together) finish under 1 s, with 0 failed. The load test's `all requests` line gives this directly: the p95 over every request and the exact count over 1 s. Per-phase percentiles can't: they bound that count but don't give it. It is not promised at 50 simultaneous users on the current plan.

**Result at realistic load (production, Dec 13, 2026 Pacific; 04:54 UTC Dec 14): met.** 311 requests, **0 failed**; over all requests p50 380 ms, **p95 536 ms**, max 960 ms; **0 of 311 at or over 1 s**.

| Phase | Client p50 / p95 / max | Server `db` p50 / p95 | Throughput |
|---|---|---|---|
| Cold start (1 call) | 960 ms | 500 ms | |
| Burst (10 first completions at the same instant) | 932 / 934 / 934 ms | 737 / 799 ms | 10.7 req/s |
| Sustained (300 repeats) | 378 / 492 / 605 ms | 326 / 446 ms | 25.7 req/s |
| **All requests** | **380 / 536 / 960 ms** | | |

The burst is the worst case and sits close to 1 s: every user's first completion starts at the same instant, and about 190 ms of each is spent outside the function (mostly opening new connections). A run 14 minutes earlier, before the `all requests` line existed, had a burst p95 of 1,028 ms and a sustained max of 1,030 ms, also with 0 failed; its share under 1 s could only be bounded (92.0-97.7%). So a burst of 10 can cross 1 s from run to run, while the run as a whole stays well under the target.

**Known limit: about 26 completions per second on the Nano compute plan.** Measured in production on Dec 5, 2026 (`npm run perf:load -- 50 30`, 1,551 requests, 0 failed):

| What | Measured |
|---|---|
| Throughput | 26.4 req/s sustained (26.2 req/s on Nov 30 at a third of the load: the same ceiling) |
| Client p50 / p95 (sustained) | 1,832 / 2,829 ms |
| `db` step p50, as the function sees it | 1,776 ms |
| Time inside Postgres per call | about 98 ms (Query Performance before/after: 1,551 calls, about 152 s) |
| PostgREST connections | 11 open, mostly idle; `max_connections` 60 |
| Database CPU during the load | 77-79% |

So about 1.68 s of each request under 50 users is spent before Postgres runs the call, while the connection pool sits mostly idle. The best explanation is the shared Nano CPU, which runs Postgres, PostgREST and the gateway together, limiting PostgREST and the gateway to about 26 req/s. It is not proven per process. Above that rate, requests do not fail; they queue, so latency grows with the number of users at once.

Why this is acceptable for now: 26 completions per second is about 94,000 per hour, far more than the planned 10+ in-person testers produce. If real load approaches it, the fixes are (B) a bigger compute size, which is also the direct test of the CPU explanation, or (C) calling Postgres directly through the transaction pooler instead of PostgREST.

## Logging and timing

*Added in v1.2 (Dec 2, 2026) to find where time goes under load. It changes no status, body or error.*

**Log line.** Every request writes one JSON line (`supabase/functions/_shared/http/RequestLog.ts`), for example:

```json
{"fn":"complete-lesson","level":"info","status":200,"ms":1750,"authMs":3,"dbMs":1700}
```

| Field | Meaning |
|---|---|
| `level` | `info` below 400, `warn` for 4xx, `error` for 5xx |
| `code` | The API error code, only when the response is an error |
| `ms` | The whole request inside the function, from the handler's start to the response |
| `authMs` | Checking the access token (`getClaims`). Left out when no token was checked (for example, no `Authorization` header) |
| `dbMs` | The `complete_lesson` call as the function sees it: the trip to the API gateway, PostgREST, waiting for a database connection, and Postgres itself. Left out when the request never reached the database (401, 400) |

The line never holds a user ID, token, answers or request body.

**Response header.** Every response from the handler carries a standard [`Server-Timing`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Headers/Server-Timing) header with the same steps, in milliseconds:

```
Server-Timing: auth;dur=3, db;dur=1700, total;dur=1750
```

A step that did not run is left out. The header is sent on every response, 401 and 405 included; it reveals only step durations, and the status code already shows which path a request took. Clients must not depend on the header; it exists so the load test (`npm run perf:load`) can report the server-side split for every request. The client's own time minus `total` is everything outside the handler: the network, the gateway, and any wait for an Edge worker (queueing or boot) before the handler starts.

---

## Test plan (maps to the 20+ Edge Function tests)

| Area | Cases |
|---|---|
| Happy path | First lesson completion → +10 XP · first scenario completion → +25 XP · response matches the schema |
| XP and duplicates | Repeat → 0 XP and `alreadyCompleted` · two concurrent submissions → XP awarded once · replayed request → no extra XP |
| Levels | Crossing a threshold → `leveledUp` · staying within a level → no level-up · level 5 → `nextLevelXp: null` |
| Streak | First ever → 1 · same day → unchanged · next day → +1 · gap of 2+ days → reset to 1 · `longest` kept after a reset · time zone moves the day boundary · repeat completion still extends the streak |
| Unlocking | First completion unlocks the next lesson · last lesson → `null` · repeat → `null` |
| Error 1 (401) | No token · expired token · a token that isn't a signed-in user's (anon key, no subject) |
| Error 2 (400) | Invalid JSON · bad UUID · missing answer · duplicate question · unknown choice · invalid time zone · wrong JSON types · answers for a different lesson · ID that breaks the ID rule |
| Error 3 (404) | Unknown lesson ID · unpublished lesson |
| Error 4 (403) | Submitting lesson 2 before lesson 1 |
| Check order | Unknown lesson with bad answers → 404 · locked lesson with bad answers → 400 |
| Atomicity | Simulated failure partway through → no partial writes |
| Logging and timing (v1.2, Jest) | Steps timed on success and on a thrown error · a step that never ran is left out of the log and the header · `ms`, `authMs`, `dbMs` rounded · load test parses the header and ignores a malformed one |

## Decisions (confirmed Oct 18, 2026)

- **Level thresholds** are 0 / 20 / 40 / 70 / 100 XP, sized for the 105-XP MVP track. They will need rescaling when more tracks are added.
- **Repeat completions keep a streak alive**, but award no XP.
- **No passing score:** submitting a complete answer set completes the lesson; `score` is informational only.
