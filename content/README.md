# Lesson Content Format (v1)

Lessons are plain JSON files, so a new lesson or a whole new track is a content change rather than new screens or a schema change.

| | |
|---|---|
| **Location** | `content/<track-slug>/NN-<lesson-slug>.json`, e.g. `content/system-design/01-scaling-basics.json` |
| **Validated by** | `src/lib/lessons/lessonSchema.ts` (the single source of truth for this format) |
| **Checked automatically** | `npm test` validates every lesson file under `content/<track>/`, so a broken lesson can't be merged (`tracks.json` is checked when the seed is built) |
| **Loaded into the database** | Each file becomes one row in `lessons`. `slug`, `title`, `kind` and `position` become columns, and the rest is stored in `lessons.content` (JSON) |
| **Database docs** | The `tracks` and `lessons` tables: [`supabase/SCHEMA.md`](../supabase/SCHEMA.md); who can read them: [`supabase/SECURITY.md`](../supabase/SECURITY.md) |

---

## File structure

```jsonc
{
  "schemaVersion": 1,
  "slug": "example-lesson",          // lower-kebab-case; must match the file name
  "title": "Example lesson",          // ≤ 80 chars
  "kind": "lesson",                   // "lesson" (10 XP) or "scenario" (25 XP)
  "position": 1,                      // 1-based order in the track; must match NN in the file name
  "estimatedMinutes": 8,              // 1–10
  "steps": [                          // shown in this order; 1–30 steps
    { "type": "concept", "id": "c1", "title": "…", "body": "…" },
    {
      "type": "question",
      "id": "q1",
      "prompt": "…?",
      "choices": [
        { "id": "a", "text": "…" },
        { "id": "b", "text": "…" }
      ],
      "correctChoiceId": "b",
      "explanation": "Why b is right and the others aren't."
    }
    // … exactly 5 questions in total
  ],
  "sources": [
    { "title": "System Design Primer: Performance vs scalability",
      "url": "https://github.com/donnemartin/system-design-primer#performance-vs-scalability",
      "license": "CC BY 4.0" }
  ]
}
```

## Fields

### Lesson
| Field | Type | Rules |
|---|---|---|
| `schemaVersion` | number | Must be `1` |
| `slug` | string | `lower-kebab-case`; unique within the track; matches the file name |
| `title` | string | 1–80 chars |
| `kind` | string | `lesson` or `scenario` |
| `position` | integer | ≥ 1; positions in a track run 1, 2, 3 … with no gaps; matches `NN` in the file name |
| `estimatedMinutes` | integer | 1–10 (plan: lessons take under 10 minutes) |
| `steps` | array | 1–30 steps; **exactly 5 `question` steps** and **at least 1 `concept` step**; step `id`s unique |
| `sources` | array | **At least 1**; every fact in the lesson must trace back to one of these |

### Step: `concept` (an explanation card)
| Field | Type | Rules |
|---|---|---|
| `type` | `"concept"` | |
| `id` | string | 1–32 chars of `a-z 0-9 -`; unique in the lesson |
| `title` | string | 1–80 chars |
| `body` | string | 1–1200 chars |

### Step: `question` (multiple choice, graded)
| Field | Type | Rules |
|---|---|---|
| `type` | `"question"` | |
| `id` | string | As above. **Never change it after publishing**: answers are stored by ID |
| `prompt` | string | 1–400 chars |
| `choices` | array | 2–5 choices, each `{ id, text }` with unique ids; `text` 1–200 chars |
| `correctChoiceId` | string | Must be one of the choice ids |
| `explanation` | string | 1–800 chars; shown after answering |

### Source
| Field | Type | Rules |
|---|---|---|
| `title` | string | 1–200 chars |
| `url` | string | Must start with `https://` |
| `license` | string | Optional; 1–50 chars. Set it when the license requires credit, e.g. `"CC BY 4.0"` for the System Design Primer |

## Track rules

`npm test` also checks each track folder as a whole:

- Every `.json` file is named `NN-<slug>.json` (two digits), where `NN` equals `position` and `<slug>` equals `slug`.
- Slugs are unique within the track.
- Positions run 1, 2, 3 … with no gaps. Lessons unlock in position order.

## Tracks: `content/tracks.json`

A JSON array with one entry per track. Each track's lessons live in the folder named by its `slug`.

```json
[
  {
    "slug": "system-design",
    "title": "System Design Fundamentals",
    "description": "Core building blocks for system design interviews: scaling, load balancing, caching, databases and more.",
    "position": 1
  }
]
```

| Field | Type | Rules |
|---|---|---|
| `slug` | string | `lower-kebab-case`; the folder name |
| `title` | string | 1–80 chars |
| `description` | string | 1–300 chars |
| `position` | integer | ≥ 1; order of tracks in the app |

Validated by `trackSchema` in `src/lib/lessons/SeedSql.ts` when `npm run seed:build` runs (not by `npm test`). Only folders listed here are loaded into the database: a folder missing from this file is still checked by `npm test`, but never seeded.

## From file to database

1. `npm run seed:build` validates every lesson again and writes `supabase/seed.sql` (generated; don't edit it by hand).
2. Locally, `npx supabase db reset` applies the migrations and then the seed. For production, `npm run seed:push` builds the seed and applies it to the linked project.

The seed **upserts** by natural key (track `slug`; track + lesson `slug`), so running it again updates lessons in place and keeps their IDs. That matters because `progress` rows point at lesson IDs. Every seeded track and lesson is set to `is_published = true`; nothing in `content/` is a draft.

**The answers are readable.** `correctChoiceId` and `explanation` are stored in `lessons.content`, which any signed-in user can read for published lessons. Grading happens only on the server (`complete_lesson()`), so a user who reads the answers can pass a lesson, but still earns its XP at most once and can't send a score.

## Scenarios

A guided scenario (e.g. *design a URL shortener*) uses the **same format** with `"kind": "scenario"`. Its 5 questions are the 5 guided steps, and concept cards set up the problem between them.

## Authoring rules

- Write in your own words. Cite, don't copy, unless the source's license allows reuse with credit (CC BY 4.0).
- AI may help draft or format, but every fact must come from a listed source, and the content expert reviews every lesson.
- Unknown fields are rejected, which catches typos like `"titel"`.
- Text is trimmed, so leading and trailing spaces don't matter.
