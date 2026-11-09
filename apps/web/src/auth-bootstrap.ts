import {
  AuthDiagnosticCodes,
  AuthDiagnosticSchema,
  type AuthDiagnostic,
} from "../../../packages/shared/src/auth-diagnostics";

export type AuthFailure = Omit<AuthDiagnostic, "origin">;
export interface AuthCallbackState {
  hasCode: boolean;
  error: string | null;
  diagnostic?: AuthFailure;
}

export const missingCallbackSession =
  "Sign-in returned without a browser session. Open the same website address you used to start sign-in, in the same browser, then try again.";
export class AuthConfigurationError extends Error {
  constructor() {
    super(
      "The API is reachable, but sign-in configuration is invalid. Check the Supabase project URL and publishable key, then reload.",
    );
    this.name = "AuthConfigurationError";
  }
}
const knownCodes = new Set<string>(AuthDiagnosticCodes);
function safeCode(...values: unknown[]): AuthDiagnostic["code"] {
  for (const value of values)
    if (typeof value === "string" && knownCodes.has(value))
      return value as AuthDiagnostic["code"];
  return "unknown";
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}
function classify(
  kind: AuthFailure["kind"],
  code: AuthFailure["code"],
  text: string,
): AuthFailure {
  // Raw descriptions are used only for classification. Never return, display,
  // persist or log them: providers can include URLs, codes, IDs and tokens.
  const source = text.slice(0, 8000);
  let reason: AuthFailure["reason"];
  if (
    code === "redirect_uri_mismatch" ||
    /redirect[_ ]uri[_ ]mismatch/i.test(source)
  )
    reason = "redirect_mismatch";
  else if (
    code === "invalid_client" ||
    code === "deleted_client" ||
    /exchange (?:external|authorization) code|exchange.*authorization.*code|invalid_client|client secret/i.test(
      source,
    )
  )
    reason = "provider_exchange";
  else if (
    ["provider_email_needs_verification", "email_not_confirmed"].includes(code)
  )
    reason = "email_unverified";
  else if (
    /user.?info|fetch (?:external )?user|user (?:details|information)|external.*email|email.*external/i.test(
      source,
    ) ||
    ["identity_already_exists", "email_exists", "unexpected_audience"].includes(
      code,
    )
  )
    reason = "provider_identity";
  else if (
    [
      "provider_disabled",
      "oauth_provider_not_supported",
      "email_provider_disabled",
    ].includes(code)
  )
    reason = "provider_disabled";
  else if (code === "signup_disabled") reason = "signup_disabled";
  else if (
    code === "invalid_credentials" ||
    /AuthInvalidCredentialsError/i.test(source)
  )
    reason = "invalid_credentials";
  else if (code === "flow_state_expired") reason = "flow_expired";
  else if (
    code === "flow_state_not_found" ||
    /code.?verifier.*(?:empty|missing|not found)|(?:empty|missing).*code.?verifier/i.test(
      source,
    )
  )
    reason = "pkce_missing";
  else if (code === "bad_code_verifier" || /pkce|code.?verifier/i.test(source))
    reason = "pkce_invalid";
  else if (
    code === "bad_oauth_state" ||
    /oauth.*state|state.*mismatch/i.test(source)
  )
    reason = "oauth_state";
  else if (code === "session_not_found") reason = "session_missing";
  else if (
    [
      "session_expired",
      "refresh_token_not_found",
      "refresh_token_already_used",
      "reauthentication_needed",
    ].includes(code)
  )
    reason = "session_expired";
  else if (
    /RetryableFetch|FetchError|Network|request_timeout/i.test(source) ||
    code === "request_timeout"
  )
    reason = "network";
  else if (
    ["over_request_rate_limit", "over_email_send_rate_limit"].includes(code)
  )
    reason = "rate_limited";
  else if (
    code === "access_denied" ||
    code === "user_banned" ||
    code === "org_internal" ||
    code === "email_address_not_authorized"
  )
    reason = "access_denied";
  else reason = kind === "callback" ? "callback_failed" : "session_restore";
  return { kind, code, reason };
}
export function authFailureMessage(failure: AuthFailure): string {
  const explanations: Record<AuthFailure["reason"], string> = {
    provider_exchange:
      "Supabase could not exchange Google's authorization code. Check that the Client ID and Client Secret saved in Supabase's Google provider belong to the same Google Web application client, then save them again.",
    provider_identity:
      "Supabase could not complete Google's account identity check. Review the Google provider settings and the corresponding Supabase Auth log entry; confirm the selected Google account has a verified email.",
    redirect_mismatch:
      "Google rejected the callback address. Add the exact Supabase callback shown in its Google provider settings to that Google client's Authorized redirect URIs.",
    provider_disabled:
      "This sign-in provider is disabled or unsupported. Enable the Google provider in this Supabase project's Authentication settings.",
    signup_disabled:
      "This Supabase project does not allow this account to sign in as a new user. Review the project's account registration settings and the existing creator account.",
    email_unverified:
      "The account email is not verified. Verify that email through the configured sign-in provider before trying again.",
    invalid_credentials:
      "The sign-in credentials were rejected. Check the account email and password, or use the Google sign-in option.",
    pkce_missing: missingCallbackSession,
    pkce_invalid: missingCallbackSession,
    flow_expired:
      "This sign-in attempt expired. Start a new attempt from the configured website address in the same browser.",
    oauth_state:
      "The sign-in state did not match this browser. Start a fresh attempt in the same browser and use one website hostname throughout.",
    origin_mismatch:
      "This page uses a different address from the configured website. Open the configured website address and start a fresh sign-in there; do not copy a callback code between addresses.",
    session_missing: missingCallbackSession,
    session_expired:
      "Your saved sign-in session expired or was revoked. Sign in again to create a new session.",
    network:
      "The sign-in service could not be reached. Check your connection and Supabase project settings, then try again.",
    rate_limited:
      "The sign-in service is rate limiting requests. Wait before starting another sign-in attempt.",
    configuration: new AuthConfigurationError().message,
    access_denied:
      "Google sign-in was not completed because access was denied. Check the selected account and this app's test-user or organization access settings.",
    callback_failed:
      "Google sign-in was not completed. Check this attempt in Supabase's Authentication logs; the safe error code is shown here.",
    session_restore:
      "Your saved sign-in session could not be restored. Please sign in again.",
  };
  const explanation = explanations[failure.reason];
  return failure.code === "unknown"
    ? explanation
    : `${explanation} Error code: ${failure.code}.`;
}
export function readAuthCallback(address: string): AuthCallbackState {
  const url = new URL(address);
  const parts = [
    url.searchParams,
    new URLSearchParams(url.hash.replace(/^#/, "")),
  ];
  const hasCode = parts.some((parameters) => parameters.has("code"));
  const errorParts = parts.find((parameters) =>
    ["error", "error_code", "error_description"].some((key) =>
      parameters.has(key),
    ),
  );
  if (!errorParts) return { hasCode, error: null };
  const diagnostic = classify(
    "callback",
    safeCode(errorParts.get("error_code"), errorParts.get("error")),
    `${errorParts.get("error") || ""} ${errorParts.get("error_description") || ""}`,
  );
  return { hasCode, error: authFailureMessage(diagnostic), diagnostic };
}
export function describeAuthError(
  error: unknown,
  callback = false,
): AuthFailure {
  if (error instanceof AuthConfigurationError)
    return { kind: "configuration", code: "unknown", reason: "configuration" };
  const raw = record(error),
    details = record(raw.details);
  const code = safeCode(details.code, raw.code, details.error);
  const description = [raw.name, raw.message, details.error]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  return classify(callback ? "callback" : "sdk", code, description);
}
export function browserOriginFailure(
  address: string,
  configured: unknown,
): AuthFailure | null {
  if (typeof configured !== "string") return null;
  try {
    const expected = new URL(configured),
      current = new URL(address);
    if (
      ["http:", "https:"].includes(expected.protocol) &&
      !expected.username &&
      !expected.password &&
      current.origin !== expected.origin
    )
      return { kind: "origin", code: "unknown", reason: "origin_mismatch" };
  } catch {
    /* Configuration validation owns malformed origins. */
  }
  return null;
}
const reported = new Set<string>();
export async function reportAuthFailure(
  failure: AuthFailure,
  origin: string,
): Promise<void> {
  const parsed = AuthDiagnosticSchema.safeParse({ ...failure, origin });
  if (!parsed.success) return;
  const fingerprint = JSON.stringify(parsed.data);
  if (reported.has(fingerprint)) return;
  reported.add(fingerprint);
  try {
    await fetch("/api/auth/diagnostics", {
      method: "POST",
      credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: fingerprint,
      keepalive: true,
    });
  } catch {
    /* A diagnostic failure must never replace the original sign-in error. */
  }
}
export function browserAuthConfiguration(
  value: unknown,
): { url: string; key: string } | null {
  if (!value || typeof value !== "object") throw new AuthConfigurationError();
  const input = value as Record<string, unknown>;
  if (!input.supabaseUrl && !input.supabaseKey) return null;
  if (
    typeof input.supabaseUrl !== "string" ||
    typeof input.supabaseKey !== "string" ||
    !input.supabaseKey.trim()
  )
    throw new AuthConfigurationError();
  try {
    const url = new URL(input.supabaseUrl);
    const localHttp =
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !localHttp) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      throw new AuthConfigurationError();
  } catch {
    throw new AuthConfigurationError();
  }
  return { url: input.supabaseUrl.trim(), key: input.supabaseKey.trim() };
}
interface AuthSessionReader<T> {
  initialize(): Promise<{ error: unknown }>;
  getSession(): Promise<{ data: { session: T | null }; error: unknown }>;
}
export async function restoreBrowserSession<T>(
  auth: AuthSessionReader<T>,
  callback: AuthCallbackState,
): Promise<{
  session: T | null;
  error: string | null;
  diagnostic?: AuthFailure;
}> {
  try {
    // Supabase performs PKCE itself; initialize() reuses its cached constructor
    // result. getSession() alone discards that initialization error.
    const initialized = await auth.initialize();
    const restored = await auth.getSession();
    const rawError = initialized.error || restored.error;
    const diagnostic = rawError
      ? describeAuthError(rawError, callback.hasCode || !!callback.error)
      : callback.diagnostic ||
        (callback.hasCode && !restored.data.session
          ? {
              kind: "callback" as const,
              code: "unknown" as const,
              reason: "session_missing" as const,
            }
          : undefined);
    return {
      session: restored.data.session,
      error: diagnostic ? authFailureMessage(diagnostic) : callback.error,
      ...(diagnostic ? { diagnostic } : {}),
    };
  } catch (error) {
    const diagnostic = describeAuthError(
      error,
      callback.hasCode || !!callback.error,
    );
    return { session: null, error: authFailureMessage(diagnostic), diagnostic };
  }
}
