import { config as dotenv } from "dotenv";
import { AppError } from "@creavate/shared";
import { parseEnvironment } from "./environment.js";
dotenv({ path: process.env.ENV_FILE || ".env", quiet: true });
export const config = parseEnvironment(process.env);
export function required<K extends keyof typeof config>(
  key: K,
): NonNullable<(typeof config)[K]> {
  const value = config[key];
  if (value === undefined || value === "")
    throw new AppError(503, `${key} is not configured`);
  return value as NonNullable<(typeof config)[K]>;
}
export function readiness() {
  return {
    database: !!config.DATABASE_URL,
    authentication: !!(config.SUPABASE_URL && config.SUPABASE_PUBLISHABLE_KEY),
    encryption: !!config.TOKEN_ENCRYPTION_KEY,
    google: !!(config.GOOGLE_CLIENT_ID && config.GOOGLE_CLIENT_SECRET),
    switch: !!(
      config.SWITCH_REGISTRATION_KEY ||
      (config.SWITCH_ROOM_ID &&
        config.SWITCH_TALENT_ID &&
        config.SWITCH_TALENT_KEY &&
        config.SWITCH_BRAND_ID &&
        config.SWITCH_BRAND_KEY &&
        config.SWITCH_CAMPAIGN_ID &&
        config.SWITCH_CAMPAIGN_KEY)
    ),
    creator: !!(config.CREATOR_AUTH_USER_ID || config.CREATOR_EMAIL),
    workers: config.ENABLE_WORKERS,
  };
}
export const googleScopes = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/calendar.events",
  ...(config.GOOGLE_DRIVE_READ_ALL
    ? ["https://www.googleapis.com/auth/drive.readonly"]
    : []),
];
