import { ConfigurationError } from "@ver2/sdk";
import type { Credentials } from "./auth.js";

export interface BackendConfig {
  bucket: string;
  accountId?: string;
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  namespace?: string;
  credentials: Credentials;
  prefix: string;
  host: string;
  port: number;
}

export function loadBackendConfig(env: Record<string, string | undefined>): BackendConfig {
  const missing: string[] = [];
  if (!env.R2_BUCKET) missing.push("R2_BUCKET");
  if (!env.R2_ACCOUNT_ID && !env.R2_ENDPOINT) missing.push("R2_ACCOUNT_ID or R2_ENDPOINT");
  if (!env.R2_ACCESS_KEY_ID) missing.push("R2_ACCESS_KEY_ID");
  if (!env.R2_SECRET_ACCESS_KEY) missing.push("R2_SECRET_ACCESS_KEY");
  if (!env.TF_BACKEND_USER) missing.push("TF_BACKEND_USER");
  if (!env.TF_BACKEND_PASSWORD) missing.push("TF_BACKEND_PASSWORD");
  if (missing.length > 0) throw new ConfigurationError(`Missing configuration: ${missing.join(", ")}.`);

  const port = env.PORT === undefined || env.PORT === "" ? 8080 : Number(env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigurationError("PORT must be an integer between 0 and 65535.");
  }
  return {
    bucket: env.R2_BUCKET as string,
    accountId: env.R2_ACCOUNT_ID || undefined,
    endpoint: env.R2_ENDPOINT || undefined,
    accessKeyId: env.R2_ACCESS_KEY_ID as string,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY as string,
    namespace: env.VER2_NAMESPACE || undefined,
    credentials: { username: env.TF_BACKEND_USER as string, password: env.TF_BACKEND_PASSWORD as string },
    prefix: env.TF_BACKEND_PREFIX || "tfstate/",
    host: env.HOST || "127.0.0.1",
    port,
  };
}
