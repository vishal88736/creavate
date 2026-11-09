import express from "express";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import type { Server } from "node:http";
import { AuthDiagnosticSchema } from "../../packages/shared/src/auth-diagnostics.js";
import { authDiagnosticHandler } from "../../apps/server/src/auth-diagnostics.js";
import { handleError } from "../../apps/server/src/errors.js";
let server: Server;
let base: string;
const received: unknown[] = [];
const fixture = {
  kind: "callback",
  code: "bad_oauth_callback",
  reason: "provider_exchange",
  origin: "http://127.0.0.1:5173",
};
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.post(
    "/api/auth/diagnostics",
    authDiagnosticHandler(async (value) => {
      received.push(value);
    }),
  );
  app.use(handleError);
  await new Promise<void>((yes) => {
    server = app.listen(0, "127.0.0.1", () => yes());
  });
  base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise<void>((yes, no) =>
    server.close((error) => (error ? no(error) : yes())),
  );
});
it("accepts an actual failure category without needing a successful login", async () => {
  const response = await fetch(base + "/api/auth/diagnostics", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: fixture.origin },
    body: JSON.stringify(fixture),
  });
  expect(response.status).toBe(204);
  expect(received).toContainEqual(fixture);
});
it.each([
  { ...fixture, code: "private-test-oauth-authorization-code" },
  { ...fixture, reason: "private-test-provider-text" },
  { ...fixture, description: "private-test-secret-value" },
  { ...fixture, origin: "http://127.0.0.1:5173/?code=private-test-code" },
  {
    ...fixture,
    origin: "http://private-test-user:private-test-password@127.0.0.1:5173",
  },
])(
  "rejects fields that might disclose codes, secrets or raw provider text",
  (value) => {
    expect(AuthDiagnosticSchema.safeParse(value).success).toBe(false);
  },
);
it("rejects a caller that claims another browser origin and does not store its record", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const count = received.length;
  try {
    const response = await fetch(base + "/api/auth/diagnostics", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://attacker.invalid",
      },
      body: JSON.stringify(fixture),
    });
    expect(response.status).toBe(403);
    expect(received).toHaveLength(count);
  } finally {
    warning.mockRestore();
  }
});
