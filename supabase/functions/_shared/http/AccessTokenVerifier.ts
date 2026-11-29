/**
 * The part of the Supabase auth client the verifier uses (`admin.auth`).
 * An interface, so tests can pass a fake instead of a real client.
 */
export interface ClaimsSource {
  getClaims(token: string): Promise<{ data: { claims?: Record<string, unknown> } | null; error: unknown }>;
}

/**
 * Turns a Supabase access token into the signed-in user's ID (contract
 * "Error 1": missing, malformed or expired token → 401).
 *
 * `getClaims` checks the signature and expiry. On top of that, only a token
 * for a signed-in user counts: role `authenticated` with a string `sub`.
 * The publishable (anon) key is a valid JWT too, but it isn't a user.
 */
export class AccessTokenVerifier {
  constructor(private readonly auth: ClaimsSource) {}

  /** Returns the user's ID, or null if the token isn't a signed-in user's. A network failure throws (→ 500). */
  async userIdOf(token: string): Promise<string | null> {
    const { data, error } = await this.auth.getClaims(token);
    const claims = data?.claims;
    if (error || !claims) return null;
    if (claims.role !== "authenticated" || typeof claims.sub !== "string" || claims.sub === "") return null;
    return claims.sub;
  }
}
