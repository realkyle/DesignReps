-- Database connections while the load test runs (read-only).
--
-- Run in the dashboard SQL Editor 2-3 times during the sustained phase of
-- `npm run perf:load -- 50 30` (about 60 s of load), and once before it.
-- Paste each result into the work log with the time it was run.
--
-- How to read it (Decisions, Dec 2):
--   * user `authenticator` is PostgREST (the Data API), which the
--     complete-lesson function goes through with `rpc`. Its row count is the
--     pool actually open; `state = 'active'` rows are running a call now.
--   * all authenticator connections active, at the same count each time:
--     the pool is full and requests queue for a connection.
--   * only 2-3 active while dbMs is high: the wait is in PostgREST or the
--     gateway, not the pool.

-- 1. The Postgres connection limit for this compute size.
show max_connections;

-- 2. Connections reserved for superusers (not available to PostgREST).
show superuser_reserved_connections;

-- 3. Open connections now, by user, app and state.
select usename, application_name, state, count(*) as connections
from pg_stat_activity
where backend_type = 'client backend'
group by usename, application_name, state
order by connections desc;

-- 4. Any per-role limit on PostgREST's login role (-1 means no limit).
select rolname, rolconnlimit
from pg_roles
where rolname = 'authenticator';

-- 5. Postgres's own time for complete_lesson (Query Performance shows the
--    same numbers). Compare with the load test's "db" line: what the
--    function waited minus what Postgres worked is time spent before Postgres
--    (gateway, PostgREST, waiting for a connection). Run after the load.
select calls,
       round(mean_exec_time::numeric, 1) as mean_ms,
       round(max_exec_time::numeric, 1) as max_ms,
       round(total_exec_time::numeric) as total_ms
from extensions.pg_stat_statements
where query ilike '%complete_lesson%'
  and query not ilike '%pg_stat_statements%'
order by calls desc;

-- Before the load (once): clear the statistics so step 5 shows only this
-- run. It resets counters, not data. Left commented so this file stays
-- read-only; or use Query Performance's reset button instead.
-- select extensions.pg_stat_statements_reset();

-- PostgREST's configured pool size is not stored in Postgres. Read it from
-- the dashboard (Project Settings > Data API, if a pool setting is shown).
-- Otherwise query 3's highest authenticator count under full load is the
-- pool in use. If that count stays below the pool, the pool isn't the queue.
