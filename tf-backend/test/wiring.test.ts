import { createVer2 } from "@ver2/sdk";
import { MemoryObjectStore } from "@ver2/sdk/memory";
import { describe, expect, it } from "vitest";

describe("workspace wiring", () => {
  it("resolves @ver2/sdk and its memory store from source", async () => {
    const ver2 = createVer2({ store: new MemoryObjectStore() });
    const put = await ver2.put("wiring.txt", "hello");
    expect(put.size).toBe(5);
  });
});
