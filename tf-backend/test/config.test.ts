import { ConfigurationError } from "@ver2/sdk";
import { describe, expect, it } from "vitest";
import { loadBackendConfig } from "../src/config.js";

const base = {
  R2_BUCKET: "bucket",
  R2_ACCOUNT_ID: "acct",
  R2_ACCESS_KEY_ID: "key",
  R2_SECRET_ACCESS_KEY: "secret",
  TF_BACKEND_USER: "ci",
  TF_BACKEND_PASSWORD: "s3cret",
};

describe("loadBackendConfig", () => {
  it("loads a complete environment with defaults", () => {
    const c = loadBackendConfig(base);
    expect(c).toMatchObject({
      bucket: "bucket",
      accountId: "acct",
      accessKeyId: "key",
      secretAccessKey: "secret",
      credentials: { username: "ci", password: "s3cret" },
      prefix: "tfstate/",
      host: "127.0.0.1",
      port: 8080,
    });
  });

  it("honors PORT, HOST, TF_BACKEND_PREFIX, VER2_NAMESPACE and R2_ENDPOINT", () => {
    const c = loadBackendConfig({
      ...base,
      R2_ACCOUNT_ID: undefined,
      R2_ENDPOINT: "https://example.test",
      PORT: "9000",
      HOST: "0.0.0.0",
      TF_BACKEND_PREFIX: "states/",
      VER2_NAMESPACE: ".mine",
    });
    expect(c).toMatchObject({ endpoint: "https://example.test", port: 9000, host: "0.0.0.0", prefix: "states/", namespace: ".mine" });
  });

  it("refuses to start without Terraform credentials", () => {
    const { TF_BACKEND_PASSWORD: _p, ...rest } = base;
    expect(() => loadBackendConfig(rest)).toThrow(ConfigurationError);
    expect(() => loadBackendConfig(rest)).toThrow(/TF_BACKEND_PASSWORD/);
    const { TF_BACKEND_USER: _u, ...rest2 } = base;
    expect(() => loadBackendConfig(rest2)).toThrow(/TF_BACKEND_USER/);
  });

  it("names every missing R2 variable", () => {
    expect(() => loadBackendConfig({ TF_BACKEND_USER: "ci", TF_BACKEND_PASSWORD: "x" })).toThrow(/R2_BUCKET.*R2_ACCOUNT_ID or R2_ENDPOINT.*R2_ACCESS_KEY_ID.*R2_SECRET_ACCESS_KEY/);
  });

  it("rejects an invalid PORT", () => {
    for (const PORT of ["abc", "-1", "70000", "1.5"]) {
      expect(() => loadBackendConfig({ ...base, PORT })).toThrow(/PORT/);
    }
  });

  it("never puts secret values in the error message", () => {
    let message = "";
    try {
      loadBackendConfig({ ...base, R2_BUCKET: undefined, PORT: "abc" });
    } catch (e) {
      message = String(e);
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("s3cret");
    expect(message).not.toContain("secret");
  });
});
