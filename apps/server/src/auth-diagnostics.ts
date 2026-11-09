import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { Request, Response } from "express";
import {
  AuthDiagnosticSchema,
  type AuthDiagnostic,
} from "../../../packages/shared/src/auth-diagnostics.js";
import { AppError } from "@creavate/shared";
import { config } from "./config.js";

let pending: Promise<void> = Promise.resolve();
async function saveDiagnostic(value: AuthDiagnostic) {
  const row = { created_at: new Date().toISOString(), ...value };
  // Diagnostics contain only an explicit enum and origin. Bounded private
  // storage supports local diagnosis when a browser is not attached.
  const save = pending
    .catch(() => {})
    .then(async () => {
      await mkdir(".local", { recursive: true, mode: 0o700 });
      let previous = "";
      try {
        previous = await readFile(".local/auth-diagnostics.jsonl", "utf8");
      } catch {
        /* first failure */
      }
      const lines = previous.split("\n").filter(Boolean).slice(-49);
      lines.push(JSON.stringify(row));
      await writeFile(
        ".local/auth-diagnostics.jsonl",
        lines.join("\n") + "\n",
        { mode: 0o600 },
      );
    });
  pending = save;
  await save;
  console.warn(
    JSON.stringify({ level: "warn", event: "auth.diagnostic", ...row }),
  );
}
export function authDiagnosticHandler(sink = saveDiagnostic) {
  return async (req: Request, res: Response) => {
    const diagnostic = AuthDiagnosticSchema.parse(req.body);
    const origin = new URL(diagnostic.origin);
    const expected = new URL(config.WEB_URL).origin;
    const localOrigin =
      config.NODE_ENV !== "production" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) &&
      origin.port === new URL(config.WEB_URL).port;
    if (diagnostic.origin !== expected && !localOrigin)
      throw new AppError(
        403,
        "Diagnostic origin does not match this workspace",
      );
    if (req.headers.origin && req.headers.origin !== diagnostic.origin)
      throw new AppError(403, "Diagnostic origin does not match this browser");
    await sink(diagnostic);
    res.sendStatus(204);
  };
}
