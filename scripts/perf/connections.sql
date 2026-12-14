-- Database connections while the load test runs (read-only).
--
-- Paste this file's contents into the dashboard SQL Editor (not its path).
-- Run queries 1-4 2-3 times during the sustained phase of
-- `npm run perf:load -- 50 30` (about 60 s of load); run query 5 before and
-- after the load (see the end of this file). Paste each result into the work
-- log with the time it was run.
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
--    (gateway, PostgREST, waiting for a connection). Run before and after
--    the load, and subtract (see the end of this file).
select calls,
       round(mean_exec_time::numeric, 1) as mean_ms,
       round(max_exec_time::numeric, 1) as max_ms,
       round(total_exec_time::numeric) as total_ms
from extensions.pg_stat_statements
where query ilike '%complete_lesson%'
  and query not ilike '%pg_stat_statements%'
order by calls desc;

-- Isolating one run: take a before and an after snapshot, and subtract.
-- Run query 5 (or read the complete_lesson row in the dashboard's Query
-- Performance) once before the load and once after. This run's calls and
-- total time are the differences; its mean is (total after - total before) /
-- (calls after - calls before). The max can't be separated this way: it is
-- the highest over all calls since the last reset.
-- Don't reset the statistics instead: pg_stat_statements_reset() is not
-- callable by the dashboard's SQL Editor role (Dec 5: "Function with name
-- extensions.pg_stat_statements_reset does not exist"), and a reset would
-- also clear the history other checks rely on.

-- PostgREST's configured pool size is not stored in Postgres. Read it from
-- the dashboard (Project Settings > Data API, if a pool setting is shown).
-- Otherwise query 3's highest authenticator count under full load is the
-- pool in use. If that count stays below the pool, the pool isn't the queue.
