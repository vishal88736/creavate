import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { X509Certificate } from "node:crypto";
import { checkServerIdentity, rootCertificates } from "node:tls";
import ConnectionParameters from "pg/lib/connection-parameters";
import { databasePoolOptions } from "../../apps/server/src/database-config.js";
import { parseEnvironment } from "../../apps/server/src/environment.js";
let directory: string;
let certificatePath: string;
const validCa = rootCertificates.find((pem) => {
  const certificate = new X509Certificate(pem);
  return (
    certificate.ca &&
    Date.parse(certificate.validFrom) <= Date.now() &&
    Date.parse(certificate.validTo) > Date.now()
  );
})!;
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "creavate-ca-test-"));
  certificatePath = join(directory, "public-test-ca.pem");
  writeFileSync(certificatePath, validCa);
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("database TLS configuration", () => {
  it("preserves the trusted CA and hostname verification through the real pg URL parser", () => {
    const options = databasePoolOptions({
      connectionString:
        "postgresql://test:test-only@database.example.invalid:5432/test?application_name=creavate-test",
      ssl: true,
      caCertPath: certificatePath,
    });
    const actual = new ConnectionParameters(options);
    expect(actual.ssl).toMatchObject({
      ca: validCa,
      rejectUnauthorized: true,
      checkServerIdentity,
    });
    expect(actual.host).toBe("database.example.invalid");
    expect(actual.application_name).toBe("creavate-test");
  });
  it.each([
    "sslmode=no-verify",
    "sslmode=require",
    "sslrootcert=other-file",
    "sslcert=other-file",
    "sslkey=other-file",
    "ssl=0",
    "ssl=no-verify",
    "sslnegotiation=direct",
    "uselibpqcompat=true",
  ])(
    "rejects URL TLS override %s before pg can replace strict SSL",
    (parameter) => {
      expect(() =>
        databasePoolOptions({
          connectionString:
            "postgresql://test:private-test-password@database.example.invalid/test?" +
            parameter,
          ssl: true,
          caCertPath: certificatePath,
        }),
      ).toThrow(/Remove TLS query parameters/);
    },
  );
  it("uses strict system certificate and hostname verification when no custom CA is configured", () => {
    const actual = new ConnectionParameters(
      databasePoolOptions({
        connectionString:
          "postgresql://test:test-only@database.example.invalid/test",
        ssl: true,
      }),
    );
    expect(actual.ssl).toEqual({
      rejectUnauthorized: true,
      checkServerIdentity,
    });
  });
  it("fails safely on an unreadable CA without echoing its path", () => {
    const privatePath = join(directory, "private-test-file-name.pem");
    let error: unknown;
    try {
      databasePoolOptions({
        connectionString:
          "postgresql://test:test-only@database.example.invalid/test",
        ssl: true,
        caCertPath: privatePath,
      });
    } catch (value) {
      error = value;
    }
    expect(String(error)).toContain("DATABASE_CA_CERT_PATH could not be read");
    expect(String(error)).not.toContain(privatePath);
  });
  it("rejects invalid certificate content without exposing file data", () => {
    const path = join(directory, "invalid.pem");
    writeFileSync(path, "PRIVATE_TEST_CERTIFICATE_VALUE");
    expect(() =>
      databasePoolOptions({
        connectionString:
          "postgresql://test:test-only@database.example.invalid/test",
        ssl: true,
        caCertPath: path,
      }),
    ).toThrow(
      "DATABASE_CA_CERT_PATH must contain valid, current PEM CA certificates",
    );
  });
  it("allows unencrypted disposable loopback PostgreSQL but refuses remote plaintext", () => {
    expect(
      databasePoolOptions({
        connectionString: "postgresql://test:test-only@127.0.0.1/test",
        ssl: false,
      }).ssl,
    ).toBe(false);
    expect(() =>
      databasePoolOptions({
        connectionString:
          "postgresql://test:test-only@database.example.invalid/test",
        ssl: false,
      }),
    ).toThrow(/DATABASE_SSL=true/);
  });
  it("does not let a duplicate host query bypass the remote TLS requirement", () => {
    expect(() =>
      databasePoolOptions({
        connectionString:
          "postgresql://test:test-only@127.0.0.1/test?host=localhost&host=database.example.invalid",
        ssl: false,
      }),
    ).toThrow(/DATABASE_SSL=true/);
  });
  it("rejects an unused CA rather than silently running without TLS", () => {
    expect(() =>
      databasePoolOptions({
        connectionString: "postgresql://test:test-only@127.0.0.1/test",
        ssl: false,
        caCertPath: certificatePath,
      }),
    ).toThrow(/requires DATABASE_SSL=true/);
  });
  it("never includes an invalid database URL in validation errors", () => {
    expect(() =>
      databasePoolOptions({
        connectionString: "private-test-invalid-url",
        ssl: true,
      }),
    ).toThrow("DATABASE_URL must be a valid PostgreSQL URL");
  });
});

describe("safe environment validation", () => {
  it("normalizes the verified creator email and trims UUID/URL settings", () => {
    const value = parseEnvironment({
      CREATOR_EMAIL: " Creator@Example.invalid ",
      CREATOR_AUTH_USER_ID: " 61f08c22-246b-4db8-8913-31bdafbd3215 ",
      SUPABASE_URL: " https://project.example.invalid ",
    });
    expect(value.CREATOR_EMAIL).toBe("creator@example.invalid");
    expect(value.CREATOR_AUTH_USER_ID).toBe(
      "61f08c22-246b-4db8-8913-31bdafbd3215",
    );
    expect(value.SUPABASE_URL).toBe("https://project.example.invalid");
  });
  it.each([
    "not-a-project-url",
    "http://project.example.invalid",
    "https://project.example.invalid/dashboard",
    "https://private-test-user:private-test-password@project.example.invalid",
    "https://project.example.invalid/?token=private-test-token",
  ])("rejects unsafe Supabase origin %s", (SUPABASE_URL) => {
    let error: unknown;
    try {
      parseEnvironment({ SUPABASE_URL });
    } catch (value) {
      error = value;
    }
    expect(String(error)).toBe(
      "AppError: Invalid environment configuration: SUPABASE_URL",
    );
    expect(String(error)).not.toContain("private-test");
  });
  it("allows HTTP loopback only in development/test", () => {
    expect(
      parseEnvironment({
        SUPABASE_URL: "http://127.0.0.1:54321",
        NODE_ENV: "test",
      }).SUPABASE_URL,
    ).toBe("http://127.0.0.1:54321");
    expect(() =>
      parseEnvironment({
        SUPABASE_URL: "http://127.0.0.1:54321",
        NODE_ENV: "production",
      }),
    ).toThrow(/SUPABASE_URL/);
  });
  it("rejects malformed creator settings with field-only errors", () => {
    expect(() =>
      parseEnvironment({
        CREATOR_EMAIL: "private-test-invalid-email",
        CREATOR_AUTH_USER_ID: "private-test-invalid-uuid",
      }),
    ).toThrow(
      "Invalid environment configuration: CREATOR_AUTH_USER_ID, CREATOR_EMAIL",
    );
  });
  it("does not expose an invalid database URL or public key in validation errors", () => {
    let error: unknown;
    try {
      parseEnvironment({
        DATABASE_URL: "private-test-invalid-database",
        SUPABASE_PUBLISHABLE_KEY: "private-test-invalid-key",
      });
    } catch (value) {
      error = value;
    }
    expect(String(error)).toBe(
      "AppError: Invalid environment configuration: DATABASE_URL, SUPABASE_PUBLISHABLE_KEY",
    );
  });
});
