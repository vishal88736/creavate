import { readFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { checkServerIdentity } from "node:tls";
import type { PoolConfig } from "pg";
import { AppError } from "@creavate/shared";

export interface DatabaseSettings {
  connectionString: string;
  ssl: boolean;
  caCertPath?: string;
}

export function databasePoolOptions(settings: DatabaseSettings): PoolConfig {
  let address: URL;
  try {
    address = new URL(settings.connectionString);
    if (
      !["postgres:", "postgresql:"].includes(address.protocol) ||
      !address.hostname
    )
      throw new Error("Invalid PostgreSQL address");
  } catch {
    throw new AppError(503, "DATABASE_URL must be a valid PostgreSQL URL");
  }
  // pg-connection-string replaces the ssl object if these query options exist.
  // Do not permit a URL to discard the CA or certificate/hostname validation.
  for (const key of address.searchParams.keys()) {
    const normalized = key.toLowerCase();
    if (normalized.startsWith("ssl") || normalized === "uselibpqcompat")
      throw new AppError(
        503,
        "Remove TLS query parameters from DATABASE_URL; use DATABASE_SSL and DATABASE_CA_CERT_PATH",
      );
  }
  const effectiveHost =
    address.searchParams.getAll("host").at(-1) || address.hostname;
  if (
    !settings.ssl &&
    !["localhost", "127.0.0.1", "[::1]", "::1"].includes(effectiveHost)
  )
    throw new AppError(
      503,
      "DATABASE_SSL=true is required for a remote database",
    );
  if (settings.caCertPath && !settings.ssl)
    throw new AppError(503, "DATABASE_CA_CERT_PATH requires DATABASE_SSL=true");
  let ca: string | undefined;
  if (settings.caCertPath) {
    try {
      ca = readFileSync(settings.caCertPath, "utf8");
    } catch {
      throw new AppError(503, "DATABASE_CA_CERT_PATH could not be read");
    }
    try {
      const certificates = ca.match(
        /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,
      );
      if (
        !certificates?.length ||
        ca
          .replace(
            /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,
            "",
          )
          .trim()
      )
        throw new Error("Not a PEM certificate bundle");
      for (const pem of certificates) {
        const certificate = new X509Certificate(pem);
        if (
          !certificate.ca ||
          Date.parse(certificate.validFrom) > Date.now() ||
          Date.parse(certificate.validTo) <= Date.now()
        )
          throw new Error("CA certificate is invalid or expired");
      }
    } catch {
      throw new AppError(
        503,
        "DATABASE_CA_CERT_PATH must contain valid, current PEM CA certificates",
      );
    }
  }
  return {
    connectionString: settings.connectionString,
    max: 10,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
    ssl: settings.ssl
      ? { rejectUnauthorized: true, checkServerIdentity, ...(ca ? { ca } : {}) }
      : false,
  };
}
