import type { SupabaseClient } from "@supabase/supabase-js";

import { AccessTokenVerifier, type ClaimsSource } from "../AccessTokenVerifier.ts";

const USER_ID = "11111111-1111-1111-1111-111111111111";

/** A fake `admin.auth` whose getClaims returns a fixed result. */
function verifierReturning(result: Awaited<ReturnType<ClaimsSource["getClaims"]>>) {
  const getClaims = jest.fn(async () => result);
  return { getClaims, verifier: new AccessTokenVerifier({ getClaims }) };
}

describe("AccessTokenVerifier", () => {
  it("accepts the real client's auth (index.ts passes admin.auth; tsc fails here if the types drift)", () => {
    const toSource = (client: SupabaseClient): ClaimsSource => client.auth;
    expect(toSource).toBeDefined();
  });

  it("returns the user ID from a signed-in user's token", async () => {
    const { verifier, getClaims } = verifierReturning({ data: { claims: { sub: USER_ID, role: "authenticated" } }, error: null });
    expect(await verifier.userIdOf("token")).toBe(USER_ID);
    expect(getClaims).toHaveBeenCalledWith("token");
  });

  it.each([
    // getClaims reports a bad signature or an expired token as an error.
    ["an expired token", { data: null, error: new Error("JWT has expired") }],
    ["a bad signature", { data: null, error: new Error("Invalid JWT signature") }],
    ["an error even with claims", { data: { claims: { sub: USER_ID, role: "authenticated" } }, error: new Error("x") }],
    ["no data and no error", { data: null, error: null }],
    ["no claims", { data: {}, error: null }],
    // Valid JWTs that aren't a signed-in user.
    ["the publishable (anon) key", { data: { claims: { role: "anon" } }, error: null }],
    ["the service-role key", { data: { claims: { role: "service_role" } }, error: null }],
    ["an anon role with a subject", { data: { claims: { sub: USER_ID, role: "anon" } }, error: null }],
    ["no subject", { data: { claims: { role: "authenticated" } }, error: null }],
    ["an empty subject", { data: { claims: { sub: "", role: "authenticated" } }, error: null }],
    ["a non-string subject", { data: { claims: { sub: 42, role: "authenticated" } }, error: null }],
  ])("%s → null (401)", async (_, result) => {
    const { verifier } = verifierReturning(result);
    expect(await verifier.userIdOf("token")).toBeNull();
  });

  it("lets a network failure throw, so the handler answers 500 rather than 401", async () => {
    const verifier = new AccessTokenVerifier({ getClaims: async () => Promise.reject(new Error("fetch failed")) });
    await expect(verifier.userIdOf("token")).rejects.toThrow("fetch failed");
  });
});
