/**
 * Edge Function entry point: wires CompleteLessonHandler to Supabase.
 * All logic lives in the handler (unit-tested); this file only connects it.
 *
 * SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase to
 * every Edge Function automatically. The service-role key stays on the
 * server; it's what allows calling complete_lesson.
 */
import { createClient } from "npm:@supabase/supabase-js@2.118.0";

import { AccessTokenVerifier } from "../_shared/http/AccessTokenVerifier.ts";
import { RESPONSE_HEADERS } from "../_shared/http/Http.ts";
import { RequestLog } from "../_shared/http/RequestLog.ts";
import { StepTimer } from "../_shared/http/StepTimer.ts";
import { CompleteLessonHandler } from "./CompleteLessonHandler.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const tokens = new AccessTokenVerifier(admin.auth);

/**
 * A handler for one request, with its two outside calls timed by `timer`.
 * Built per request because the timer is per request; it's a plain object,
 * so this costs nothing next to the calls themselves.
 */
function handlerFor(timer: StepTimer): CompleteLessonHandler {
  return new CompleteLessonHandler({
    // Checks signature and expiry; only signed-in users count (unit-tested in AccessTokenVerifier.test.ts).
    verifyAccessToken: (token) => timer.time("auth", () => tokens.userIdOf(token)),

    completeLesson: ({ userId, lessonId, answers, timezone }) =>
      timer.time("db", async () => {
        const { data, error } = await admin.rpc("complete_lesson", {
          p_user_id: userId,
          p_lesson_id: lessonId,
          p_answers: answers,
          p_timezone: timezone,
        });
        if (error) throw error;
        return data;
      }),

    logError(message, error) {
      console.error(RequestLog.failure("complete-lesson", message, error));
    },
  });
}

Deno.serve(async (req) => {
  const timer = StepTimer.start(() => performance.now());
  const response = await handlerFor(timer).handle({
    method: req.method,
    authorization: req.headers.get("Authorization"),
    readBody: () => req.text(),
  });
  const totalMs = timer.totalMs(); // read once, so the log and the header agree
  // Duration feeds the "95% under 1 second" performance metric; authMs and dbMs
  // split it (api/complete-lesson.md, "Logging and timing").
  console.log(
    RequestLog.summary({
      fn: "complete-lesson",
      status: response.status,
      ms: totalMs,
      code: RequestLog.errorCodeOf(response.body),
      authMs: timer.ms("auth"),
      dbMs: timer.ms("db"),
    }),
  );
  return new Response(response.body, {
    status: response.status,
    headers: { ...RESPONSE_HEADERS, "Server-Timing": timer.serverTiming(totalMs) },
  });
});
