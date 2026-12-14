# Database schema

The Postgres schema behind DesignReps, as the migrations in [`migrations/`](migrations/) build it. There are 5 tables in `public`, 2 triggers and 4 functions. All of it is created only through migrations, never in the dashboard.

- **Who can read and write what:** [`SECURITY.md`](SECURITY.md) (Row Level Security and function grants).
- **What clients can call:** [`../api/README.md`](../api/README.md).
- **What goes in `lessons.content`:** the lesson format, [`../content/README.md`](../content/README.md).
- **Kept in sync by a test:** `scripts/schema/__tests__/schemaDocs.test.ts` reads the migrations and fails if a table, column, trigger, index or function here is missing, if this page names a table or column that doesn't exist, or if a function's security mode is wrong. It checks names and security modes; the types, defaults and constraints below were checked by hand against the SQL (Dec 13, 2026).

| Migration | Adds |
|---|---|
| `20261026034313_create_core_schema.sql` | The 5 tables, their constraints, both triggers, RLS turned on with no policies (deny all) |
| `20261029161929_complete_lesson_function.sql` | `complete_lesson()`: grading and game rules in one transaction |
| `20261101194706_read_policies.sql` | The 4 read-only RLS policies |
| `20261109045808_log_event_function.sql` | `log_event()` and the `events` index |

## Entity-relationship diagram

![Entity-relationship diagram of the 5 tables and auth.users](../.github/assets/erd.png)

The image above is drawn from [`.github/assets/erd.html`](../.github/assets/erd.html). The same diagram as Mermaid, which GitHub draws from text, so it changes in the same diff as a migration:

```mermaid
erDiagram
    AUTH_USERS["auth.users (Supabase Auth)"] ||--|| users : "id, on delete cascade"
    tracks ||--o{ lessons : "track_id, on delete cascade"
    users ||--o{ progress : "user_id, on delete cascade"
    lessons ||--o{ progress : "lesson_id, on delete cascade"
    users ||--o{ events : "user_id, on delete cascade"
    lessons |o--o{ events : "lesson_id, on delete set null"

    AUTH_USERS {
        uuid id PK
    }
    tracks {
        uuid id PK
        text slug UK
        text title
        text description
        integer position UK
        boolean is_published
        timestamptz created_at
    }
    lessons {
        uuid id PK
        uuid track_id FK
        text slug "unique per track"
        text title
        text kind "lesson | scenario"
        integer position "unique per track"
        jsonb content
        boolean is_published
        timestamptz created_at
        timestamptz updated_at
    }
    users {
        uuid id PK, FK
        integer xp
        smallint level "1-5"
        integer streak_current
        integer streak_longest
        date last_active_date
        text tier "free | premium"
        timestamptz created_at
    }
    progress {
        uuid user_id PK, FK
        uuid lesson_id PK, FK
        smallint best_score
        integer completion_count
        timestamptz completed_at
        timestamptz last_completed_at
    }
    events {
        bigint id PK
        uuid user_id FK
        text type
        uuid lesson_id FK "nullable"
        timestamptz occurred_at
    }
```

**How to read it.** `tracks` and `lessons` are the shared catalog, the same for everyone. `users`, `progress` and `events` are per-user. `progress` is the join table between users and lessons, and its composite primary key `(user_id, lesson_id)` is what stops XP being awarded twice for the same lesson. Deleting an account in Supabase Auth cascades through `users` to that user's `progress` and `events`; the catalog is untouched.

## Tables

Types, defaults and constraints are copied from the migrations (checked by hand; the test checks the column names). "Check" means a Postgres `CHECK` constraint: the database rejects a row that breaks it, whoever writes it.

### `tracks`

A learning path, such as "System Design Fundamentals". Ordered by `position` on the home screen.

| Column | Type | Default | Constraints |
|---|---|---|---|
| `id` | `uuid` | `gen_random_uuid()` | Primary key |
| `slug` | `text` | | Not null, unique, check: lower-case words joined by `-` |
| `title` | `text` | | Not null, check: not blank |
| `description` | `text` | | Nullable |
| `position` | `integer` | | Not null, unique, check: `> 0` |
| `is_published` | `boolean` | `false` | Not null. Unpublished tracks are invisible to the app |
| `created_at` | `timestamptz` | `now()` | Not null |

### `lessons`

One lesson or guided scenario. The lesson body is JSON in `content` (format: [`content/README.md`](../content/README.md)), so a new lesson needs no schema or screen change.

| Column | Type | Default | Constraints |
|---|---|---|---|
| `id` | `uuid` | `gen_random_uuid()` | Primary key |
| `track_id` | `uuid` | | Not null, foreign key to `tracks.id`, on delete cascade |
| `slug` | `text` | | Not null, check: lower-case words joined by `-`; unique with `track_id` |
| `title` | `text` | | Not null, check: not blank |
| `kind` | `text` | `'lesson'` | Not null, check: `lesson` or `scenario` (decides 10 or 25 XP) |
| `position` | `integer` | | Not null, check: `> 0`; unique with `track_id`. Lesson *n* unlocks after lesson *n* - 1 |
| `content` | `jsonb` | | Not null, check: a JSON object |
| `is_published` | `boolean` | `false` | Not null |
| `created_at` | `timestamptz` | `now()` | Not null |
| `updated_at` | `timestamptz` | `now()` | Not null. Kept current by the `lessons_set_updated_at` trigger |

### `users`

App profile and game state, one row per Supabase Auth account. Created by the `on_auth_user_created` trigger and written afterwards only by `complete_lesson()`.

| Column | Type | Default | Constraints |
|---|---|---|---|
| `id` | `uuid` | | Primary key, foreign key to `auth.users.id`, on delete cascade |
| `xp` | `integer` | `0` | Not null, check: `>= 0` |
| `level` | `smallint` | `1` | Not null, check: between 1 and 5 |
| `streak_current` | `integer` | `0` | Not null, check: `>= 0` |
| `streak_longest` | `integer` | `0` | Not null, check: `>= streak_current` |
| `last_active_date` | `date` | | Nullable. Calendar day of the last completion, in the user's time zone; drives the streak |
| `tier` | `text` | `'free'` | Not null, check: `free` or `premium` (no paid tier exists yet) |
| `created_at` | `timestamptz` | `now()` | Not null |

### `progress`

Which user completed which lesson. One row per (user, lesson), however many times it is repeated.

| Column | Type | Default | Constraints |
|---|---|---|---|
| `user_id` | `uuid` | | Not null, primary key (with `lesson_id`), foreign key to `users.id`, on delete cascade |
| `lesson_id` | `uuid` | | Not null, primary key (with `user_id`), foreign key to `lessons.id`, on delete cascade |
| `best_score` | `smallint` | | Not null, check: `>= 0` |
| `completion_count` | `integer` | `1` | Not null, check: `>= 1` |
| `completed_at` | `timestamptz` | `now()` | Not null. First completion |
| `last_completed_at` | `timestamptz` | `now()` | Not null, check: `>= completed_at` |

### `events`

Usage log for the engagement metrics. No answers and no personal details: only what happened, to which lesson, and when.

| Column | Type | Default | Constraints |
|---|---|---|---|
| `id` | `bigint` | generated always as identity | Primary key |
| `user_id` | `uuid` | | Not null, foreign key to `users.id`, on delete cascade |
| `type` | `text` | | Not null, check: `app_opened`, `lesson_started`, `lesson_completed` or `scenario_completed` |
| `lesson_id` | `uuid` | | Nullable, foreign key to `lessons.id`, on delete set null (the event survives a deleted lesson) |
| `occurred_at` | `timestamptz` | `now()` | Not null. Always the server's clock |

## Indexes

Postgres creates an index for every primary key and unique constraint. One more is created explicitly.

| Index | On | Why |
|---|---|---|
| Primary keys | `tracks.id`, `lessons.id`, `users.id`, `progress (user_id, lesson_id)`, `events.id` | Lookups by ID; the `progress` key is also the duplicate guard |
| Unique constraints | `tracks.slug`, `tracks.position`, `lessons (track_id, slug)`, `lessons (track_id, position)` | `(track_id, position)` also serves "the lessons of a track, in order" and the unlock check |
| `events_user_type_occurred_at_idx` | `events (user_id, type, occurred_at desc)` | The 60-second rate-limit lookup in `log_event()`, and per-user metric queries |

Foreign keys don't get an index automatically. `progress.lesson_id` and `events.lesson_id` have none: they are only used by cascades when a lesson is deleted, which is rare, so no index was added.

## Triggers

| Trigger | On | Calls | Does |
|---|---|---|---|
| `lessons_set_updated_at` | `before update on public.lessons`, each row | `set_updated_at()` | Sets `updated_at = now()`, so content edits are traceable |
| `on_auth_user_created` | `after insert on auth.users`, each row | `handle_new_auth_user()` | Inserts the matching `public.users` row at sign-up, with all game state at its defaults |

## Functions

All 4 set `search_path = ''` and use schema-qualified names, so a table created in another schema can't be picked up by mistake. Who may call each one is in [`SECURITY.md`](SECURITY.md#function-grants).

| Function | Returns | Security | Does |
|---|---|---|---|
| `set_updated_at()` | `trigger` | invoker | Trigger function for `lessons_set_updated_at` |
| `handle_new_auth_user()` | `trigger` | definer | Trigger function for `on_auth_user_created`. Definer because the signing-up user can't insert into `public.users` |
| `complete_lesson(p_user_id uuid, p_lesson_id uuid, p_answers jsonb, p_timezone text default 'UTC')` | `jsonb` | invoker | Locks the user's row (`select ... for update`), grades the answers against `lessons.content`, applies the XP, level, streak and unlock rules, and writes `progress`, `users` and one `events` row, all in one transaction. Contract errors are returned as `{ "error": ... }` JSON before any write; anything unexpected raises and rolls back. Rules: [`api/complete-lesson.md`](../api/complete-lesson.md#game-rules) |
| `log_event(p_type text, p_lesson_id uuid default null)` | `boolean` | definer | Inserts an `app_opened` or `lesson_started` event for `auth.uid()`; returns `false` and writes nothing if the same event was logged in the last 60 seconds. Contract: [`api/log-event.md`](../api/log-event.md) |
