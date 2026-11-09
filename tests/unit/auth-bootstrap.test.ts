import { afterEach, describe, expect, it, vi } from "vitest";
import {
  browserAuthConfiguration,
  missingCallbackSession,
  readAuthCallback,
  restoreBrowserSession,
  authFailureMessage,
  describeAuthError,
  browserOriginFailure,
  reportAuthFailure,
} from "../../apps/web/src/auth-bootstrap.js";

describe("browser auth callback diagnostics", () => {
  it("identifies a callback code without retaining or exposing its value", () => {
    const result = readAuthCallback(
      "http://localhost:5173/?view=profile&code=private-test-code",
    );
    expect(result).toEqual({ hasCode: true, error: null });
    expect(JSON.stringify(result)).not.toContain("private-test-code");
  });
  it.each([
    "?error=access_denied&error_description=private-test-token",
    "#error=server_error&error_description=private-test-token",
  ])("shows safe guidance for provider failure %s", (parameters) => {
    const result = readAuthCallback("http://localhost:5173/" + parameters);
    expect(result.error).toMatch(/Google sign-in was not completed/);
    expect(result.error).not.toContain("private-test-token");
  });
  it("retains initialization errors that getSession itself does not return", async () => {
    const auth = {
      initialize: vi.fn(async () => ({
        error: {
          name: "AuthPKCEGrantCodeExchangeError",
          message: "code verifier mismatch private-test-code",
        },
      })),
      getSession: vi.fn(async () => ({ data: { session: null }, error: null })),
    };
    const result = await restoreBrowserSession(auth, {
      hasCode: true,
      error: null,
    });
    expect(result.error).toBe(missingCallbackSession);
    expect(auth.initialize).toHaveBeenCalledTimes(1);
    expect(auth.getSession).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain("private-test-code");
  });
  it("reports a code callback with no restored session instead of silently remaining signed out", async () => {
    const result = await restoreBrowserSession(
      {
        initialize: async () => ({ error: null }),
        getSession: async () => ({ data: { session: null }, error: null }),
      },
      { hasCode: true, error: null },
    );
    expect(result.error).toBe(missingCallbackSession);
  });
  it("keeps an existing session when a separate callback attempt fails", async () => {
    const existing = { user: { id: "test-existing-user" } };
    const result = await restoreBrowserSession(
      {
        initialize: async () => ({ error: { code: "access_denied" } }),
        getSession: async () => ({ data: { session: existing }, error: null }),
      },
      { hasCode: false, error: "Google sign-in was not completed." },
    );
    expect(result.session).toBe(existing);
    expect(result.error).toMatch(/not completed/);
  });
  it("does not fabricate a successful session and makes no manual code-exchange call", async () => {
    const existing = { user: { id: "test-user" } };
    const auth = {
      initialize: vi.fn(async () => ({ error: null })),
      getSession: vi.fn(async () => ({
        data: { session: existing },
        error: null,
      })),
      exchangeCodeForSession: vi.fn(),
    };
    const result = await restoreBrowserSession(auth, {
      hasCode: true,
      error: null,
    });
    expect(result).toEqual({ session: existing, error: null });
    expect(auth.exchangeCodeForSession).not.toHaveBeenCalled();
  });
  it("distinguishes a sign-in service network error from a workspace API failure without leaking details", async () => {
    const result = await restoreBrowserSession(
      {
        initialize: async () => {
          throw {
            name: "AuthRetryableFetchError",
            message: "private-test-provider-detail",
          };
        },
        getSession: async () => ({ data: { session: null }, error: null }),
      },
      { hasCode: false, error: null },
    );
    expect(result.error).toMatch(/sign-in service could not be reached/);
    expect(result.error).not.toContain("private-test-provider-detail");
  });
});

describe("public sign-in configuration diagnostics", () => {
  it("distinguishes absent auth setup from malformed configuration", () => {
    expect(
      browserAuthConfiguration({ supabaseUrl: null, supabaseKey: null }),
    ).toBeNull();
    expect(() =>
      browserAuthConfiguration({
        supabaseUrl: "private-test-invalid-url",
        supabaseKey: "test-only-key",
      }),
    ).toThrow(/API is reachable, but sign-in configuration is invalid/);
    expect(() =>
      browserAuthConfiguration({
        supabaseUrl: "https://project.example.invalid",
        supabaseKey: null,
      }),
    ).toThrow(/configuration is invalid/);
  });
  it("never echoes URL credentials, query tokens or configured key values", () => {
    let error: unknown;
    try {
      browserAuthConfiguration({
        supabaseUrl:
          "https://private-test-user:private-test-password@project.example.invalid/?token=private-test-token",
        supabaseKey: "private-test-key",
      });
    } catch (value) {
      error = value;
    }
    expect(String(error)).not.toContain("private-test");
  });
  it("accepts a correctly formed project origin and public client configuration", () => {
    expect(
      browserAuthConfiguration({
        supabaseUrl: "https://project.example.invalid",
        supabaseKey: "test-only-key",
      }),
    ).toEqual({ url: "https://project.example.invalid", key: "test-only-key" });
  });
});

afterEach(() => vi.unstubAllGlobals());
describe("safe actionable auth failure details", () => {
  it("surfaces Supabase's exact allowlisted error code and classifies provider exchange failure without echoing description", () => {
    const result = readAuthCallback(
      "http://127.0.0.1:5173/?error=server_error&error_code=unexpected_failure&error_description=Unable%20to%20exchange%20external%20code%3A%20private-test-token&state=private-test-state",
    );
    expect(result.diagnostic).toEqual({
      kind: "callback",
      code: "unexpected_failure",
      reason: "provider_exchange",
    });
    expect(result.error).toContain(
      "Client ID and Client Secret saved in Supabase",
    );
    expect(result.error).toContain("Error code: unexpected_failure");
    expect(JSON.stringify(result)).not.toContain("private-test");
  });
  it("reads SDK callback code from details.code rather than losing it", () => {
    const diagnostic = describeAuthError(
      {
        name: "AuthImplicitGrantRedirectError",
        message: "Unable to exchange external code: private-test-token",
        details: { code: "unexpected_failure", error: "server_error" },
      },
      true,
    );
    expect(diagnostic).toEqual({
      kind: "callback",
      code: "unexpected_failure",
      reason: "provider_exchange",
    });
    expect(authFailureMessage(diagnostic)).not.toContain("private-test-token");
  });
  it.each([
    ["redirect_uri_mismatch", "", "redirect_mismatch"],
    ["invalid_client", "", "provider_exchange"],
    ["provider_disabled", "", "provider_disabled"],
    ["signup_disabled", "", "signup_disabled"],
    ["provider_email_needs_verification", "", "email_unverified"],
    ["invalid_credentials", "", "invalid_credentials"],
    ["flow_state_not_found", "", "pkce_missing"],
    ["bad_code_verifier", "", "pkce_invalid"],
    ["flow_state_expired", "", "flow_expired"],
    ["bad_oauth_state", "", "oauth_state"],
    ["session_not_found", "", "session_missing"],
    ["session_expired", "", "session_expired"],
    ["request_timeout", "", "network"],
    ["over_request_rate_limit", "", "rate_limited"],
    ["access_denied", "", "access_denied"],
    [
      "unexpected_failure",
      "Error fetching user information from external provider private-test-secret",
      "provider_identity",
    ],
  ])("maps %s to the specific safe reason %s", (code, message, reason) => {
    const diagnostic = describeAuthError({ code, message });
    expect(diagnostic.reason).toBe(reason);
    expect(authFailureMessage(diagnostic)).not.toContain("private-test-secret");
  });
  it("never returns arbitrary callback codes or raw provider descriptions", () => {
    const result = readAuthCallback(
      "http://127.0.0.1:5173/#error=private-test-error&error_code=private-test-code&error_description=private-test-description&access_token=private-test-token",
    );
    expect(result.diagnostic?.code).toBe("unknown");
    expect(JSON.stringify(result)).not.toContain("private-test");
  });
  it("identifies an actual browser origin mismatch without retaining a callback code", () => {
    const result = browserOriginFailure(
      "http://localhost:5173/?code=private-test-code",
      "http://127.0.0.1:5173",
    );
    expect(result).toEqual({
      kind: "origin",
      code: "unknown",
      reason: "origin_mismatch",
    });
    expect(JSON.stringify(result)).not.toContain("private-test-code");
    expect(
      browserOriginFailure(
        "http://127.0.0.1:5173/?view=profile",
        "http://127.0.0.1:5173",
      ),
    ).toBeNull();
  });
  it("reports only observed safe metadata once and sends no credentials", async () => {
    const request = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", request);
    const diagnostic = describeAuthError(
      { code: "invalid_client", message: "private-test-secret" },
      true,
    );
    await reportAuthFailure(diagnostic, "http://127.0.0.1:5173");
    await reportAuthFailure(diagnostic, "http://127.0.0.1:5173");
    expect(request).toHaveBeenCalledTimes(1);
    const [path, options] = request.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(path).toBe("/api/auth/diagnostics");
    expect(options.credentials).toBe("omit");
    expect(JSON.parse(String(options.body))).toEqual({
      ...diagnostic,
      origin: "http://127.0.0.1:5173",
    });
    expect(String(options.body)).not.toContain("private-test");
    expect(options.headers).toEqual({ "Content-Type": "application/json" });
  });
  it("refuses any diagnostic payload with extra fields or a URL instead of an origin", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await reportAuthFailure(
      {
        kind: "sdk",
        code: "unknown",
        reason: "session_restore",
        raw: "private-test-token",
      } as never,
      "http://127.0.0.1:5173",
    );
    await reportAuthFailure(
      { kind: "sdk", code: "unknown", reason: "session_restore" },
      "http://127.0.0.1:5173/?code=private-test-code",
    );
    expect(request).not.toHaveBeenCalled();
  });
});
