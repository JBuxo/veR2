import { sha256 } from "./digest.js";

export interface Credentials {
  username: string;
  password: string;
}

/** Parse `Authorization: Basic base64(user:password)`; null when absent or malformed. */
export function parseBasicAuth(header: string | null): Credentials | null {
  if (!header) return null;
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match) return null;
  let decoded: string;
  try {
    const binary = atob(match[1] as string);
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

// Compare fixed-length digests so neither the length nor the position of a mismatch leaks through timing.
function equalDigests(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= (a[i] as number) ^ (b[i] ?? 0);
  return diff === 0;
}

export async function isAuthorized(req: Request, expected: Credentials): Promise<boolean> {
  const given = parseBasicAuth(req.headers.get("authorization"));
  if (!given) return false;
  const [givenUser, givenPass, wantUser, wantPass] = await Promise.all([
    sha256(given.username),
    sha256(given.password),
    sha256(expected.username),
    sha256(expected.password),
  ]);
  // Evaluate both before combining so a wrong username doesn't skip the password comparison.
  const userOk = equalDigests(givenUser, wantUser);
  const passOk = equalDigests(givenPass, wantPass);
  return userOk && passOk;
}
