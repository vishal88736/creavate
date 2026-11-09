import { z } from "zod";

// Explicit provider/SDK codes only. Neither an OAuth authorization code nor raw
// provider text is a diagnostic code. This module must remain browser-safe.
export const AuthDiagnosticCodes = [
  "unknown",
  "unexpected_failure",
  "server_error",
  "validation_failed",
  "bad_json",
  "email_exists",
  "bad_jwt",
  "no_authorization",
  "user_not_found",
  "session_not_found",
  "session_expired",
  "refresh_token_not_found",
  "refresh_token_already_used",
  "flow_state_not_found",
  "flow_state_expired",
  "signup_disabled",
  "user_banned",
  "provider_email_needs_verification",
  "bad_oauth_state",
  "bad_oauth_callback",
  "oauth_provider_not_supported",
  "unexpected_audience",
  "identity_already_exists",
  "email_provider_disabled",
  "provider_disabled",
  "email_not_confirmed",
  "reauthentication_needed",
  "over_request_rate_limit",
  "over_email_send_rate_limit",
  "bad_code_verifier",
  "request_timeout",
  "invalid_credentials",
  "email_address_not_authorized",
  "email_address_invalid",
  "redirect_uri_mismatch",
  "invalid_client",
  "deleted_client",
  "invalid_request",
  "invalid_scope",
  "access_denied",
  "org_internal",
] as const;
export const AuthDiagnosticReasons = [
  "provider_exchange",
  "provider_identity",
  "redirect_mismatch",
  "provider_disabled",
  "signup_disabled",
  "email_unverified",
  "invalid_credentials",
  "pkce_missing",
  "pkce_invalid",
  "flow_expired",
  "oauth_state",
  "origin_mismatch",
  "session_missing",
  "session_expired",
  "network",
  "rate_limited",
  "configuration",
  "access_denied",
  "callback_failed",
  "session_restore",
] as const;
export const AuthDiagnosticSchema = z
  .object({
    kind: z.enum(["callback", "sdk", "configuration", "origin"]),
    code: z.enum(AuthDiagnosticCodes),
    reason: z.enum(AuthDiagnosticReasons),
    origin: z
      .string()
      .max(300)
      .refine((value) => {
        try {
          const url = new URL(value);
          return (
            ["http:", "https:"].includes(url.protocol) && url.origin === value
          );
        } catch {
          return false;
        }
      }, "Diagnostic origin must be an HTTP origin without path, credentials or query"),
  })
  .strict();
export type AuthDiagnostic = z.infer<typeof AuthDiagnosticSchema>;
