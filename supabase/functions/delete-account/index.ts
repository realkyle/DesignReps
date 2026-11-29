/**
 * Edge Function entry point: wires DeleteAccountHandler to Supabase.
 * All logic lives in the handler (unit-tested); this file only connects it.
 *
 * Deleting an auth user needs the admin API, which needs the service-role
 * key. That key is provided by Supabase to every Edge Function and never
 * leaves the server.
 */
import { createClient } from "npm:@supabase/supabase-js@2.118.0";

import { AccessTokenVerifier } from "../_shared/http/AccessTokenVerifier.ts";
import { RESPONSE_HEADERS } from "../_shared/http/Http.ts";
import { RequestLog } from "../_shared/http/RequestLog.ts";
import { DeleteAccountHandler } from "./DeleteAccountHandler.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const tokens = new AccessTokenVerifier(admin.auth);

const handler = new DeleteAccountHandler({
  // Checks signature and expiry; only signed-in users count (unit-tested in AccessTokenVerifier.test.ts).
  verifyAccessToken: (token) => tokens.userIdOf(token),

  async deleteUser(userId) {
    // Hard delete (not soft): the cascade removes users, progress and events.
    const { error } = await admin.auth.admin.deleteUser(userId);
    if (error) throw error;
  },

  logError(message, error) {
    console.error(RequestLog.failure("delete-account", message, error));
  },
});

Deno.serve(async (req) => {
  const started = performance.now();
  const response = await handler.handle({
    method: req.method,
    authorization: req.headers.get("Authorization"),
    readBody: () => req.text(),
  });
  // Never logs the user ID: after deletion, nothing should tie logs to the person.
  console.log(
    RequestLog.summary({
      fn: "delete-account",
      status: response.status,
      ms: performance.now() - started,
      code: RequestLog.errorCodeOf(response.body),
    }),
  );
  return new Response(response.body, { status: response.status, headers: RESPONSE_HEADERS });
});
