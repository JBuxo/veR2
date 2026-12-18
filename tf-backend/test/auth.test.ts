import { describe, expect, it } from "vitest";
import { isAuthorized, parseBasicAuth } from "../src/auth.js";

const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
const creds = { username: "ci", password: "s3cret" };
const req = (authorization?: string) => new Request("http://tf.test/states/prod", { headers: authorization ? { authorization } : {} });

describe("parseBasicAuth", () => {
  it("parses user and password", () => {
    expect(parseBasicAuth(basic("ci", "s3cret"))).toEqual({ username: "ci", password: "s3cret" });
  });

  it("keeps colons inside the password", () => {
    expect(parseBasicAuth(basic("ci", "a:b:c"))).toEqual({ username: "ci", password: "a:b:c" });
  });

  it("decodes UTF-8", () => {
    expect(parseBasicAuth(basic("ci", "pässwörd"))).toEqual({ username: "ci", password: "pässwörd" });
  });

  it("rejects missing, wrong-scheme and malformed headers", () => {
    expect(parseBasicAuth(null)).toBeNull();
    expect(parseBasicAuth("Bearer abc")).toBeNull();
    expect(parseBasicAuth("Basic !!!not-base64!!!")).toBeNull();
    expect(parseBasicAuth(`Basic ${Buffer.from("nocolon").toString("base64")}`)).toBeNull();
  });
});

describe("isAuthorized", () => {
  it("accepts the configured credentials", async () => {
    expect(await isAuthorized(req(basic("ci", "s3cret")), creds)).toBe(true);
  });

  it("rejects a wrong password, a wrong user, and no header", async () => {
    expect(await isAuthorized(req(basic("ci", "nope")), creds)).toBe(false);
    expect(await isAuthorized(req(basic("root", "s3cret")), creds)).toBe(false);
    expect(await isAuthorized(req(), creds)).toBe(false);
  });

  it("rejects a prefix of the password", async () => {
    expect(await isAuthorized(req(basic("ci", "s3cre")), creds)).toBe(false);
  });
});
