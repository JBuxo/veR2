import { ConcurrencyConflictError, CorruptManifestError, InvalidKeyError, OperationIncompleteError, StorageError, StoreError } from "@ver2/sdk";
import { describe, expect, it } from "vitest";
import { errorResponse } from "../src/errors.js";

describe("errorResponse", () => {
  it("maps an invalid key to 400", async () => {
    const res = errorResponse(new InvalidKeyError("a/../b", "dot segment"));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("dot segment");
  });

  it("maps a concurrency conflict to a retryable 503", () => {
    const res = errorResponse(new ConcurrencyConflictError("k", "busy"));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("2");
  });

  it("maps rate limiting and 5xx from storage to a retryable 503", () => {
    expect(errorResponse(new StoreError("rate-limited", "slow down", 429)).status).toBe(503);
    expect(errorResponse(new StoreError("other", "boom", 502)).status).toBe(503);
    expect(errorResponse(new StorageError("net", { retryable: true })).headers.get("retry-after")).toBe("2");
  });

  it("surfaces an incomplete operation as a non-retryable 500 that names reconcile", async () => {
    const res = errorResponse(new OperationIncompleteError("tfstate/prod", "op1", "state unknown"));
    expect(res.status).toBe(500);
    expect(res.headers.get("retry-after")).toBeNull();
    expect(await res.text()).toContain("ver2 reconcile");
  });

  it("surfaces a corrupt manifest as 500 with its message", async () => {
    const res = errorResponse(new CorruptManifestError("k", "bad json"));
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("bad json");
  });

  it("does not leak the message of unknown errors", async () => {
    const res = errorResponse(new Error("secret internals"));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("secret internals");
  });

  it("does not leak the message of a non-retryable storage error", async () => {
    const res = errorResponse(new StoreError("other", "bucket my-prod-bucket denied", 403));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("my-prod-bucket");
  });
});
