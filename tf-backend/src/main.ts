#!/usr/bin/env node
import { S3ObjectStore } from "@ver2/sdk/s3";
import { loadBackendConfig } from "./config.js";
import { createHandler } from "./handler.js";
import { serve } from "./node.js";

try {
  const config = loadBackendConfig(process.env);
  const store = new S3ObjectStore({
    bucket: config.bucket,
    accountId: config.accountId,
    endpoint: config.endpoint,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
  });
  const handler = createHandler({
    store,
    credentials: config.credentials,
    namespace: config.namespace,
    prefix: config.prefix,
    log: (line) => console.log(line),
  });
  const server = await serve(handler, { port: config.port, host: config.host });
  console.log(`ver2-tf-backend listening on http://${config.host}:${config.port} (prefix ${config.prefix})`);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => server.close());
} catch (e) {
  // Configuration errors name variables, never values.
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
}
