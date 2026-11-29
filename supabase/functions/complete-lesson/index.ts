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
import { CompleteLessonHandler } from "./CompleteLessonHandler.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const tokens = new AccessTokenVerifier(admin.auth);

const handler = new CompleteLessonHandler({
  // Checks signature and expiry; only signed-in users count (unit-tested in AccessTokenVerifier.test.ts).
  verifyAccessToken: (token) => tokens.userIdOf(token),

  async completeLesson({ userId, lessonId, answers, timezone }) {
    const { data, error } = await admin.rpc("complete_lesson", {
      p_user_id: userId,
      p_lesson_id: lessonId,
      p_answers: answers,
      p_timezone: timezone,
    });
    if (error) throw error;
    return data;
  },

  logError(message, error) {
    console.error(RequestLog.failure("complete-lesson", message, error));
  },
});

Deno.serve(async (req) => {
  const started = performance.now();
  const response = await handler.handle({
    method: req.method,
    authorization: req.headers.get("Authorization"),
    readBody: () => req.text(),
  });
  // Duration feeds the "95% under 1 second" performance metric.
  console.log(
    RequestLog.summary({
      fn: "complete-lesson",
      status: response.status,
      ms: performance.now() - started,
      code: RequestLog.errorCodeOf(response.body),
    }),
  );
  return new Response(response.body, { status: response.status, headers: RESPONSE_HEADERS });
});
