import type { Deps } from "./deps.js";
import { sha256Hex } from "./digest.js";
import { ok, textResponse } from "./http.js";
import { guardWrite } from "./lock-handlers.js";

const STATE_HEADERS = { contentType: "application/json" };

/**
 * Read the live object directly, not a version object: it is what any direct reader would see (the read path
 * never changes), and it includes a direct write veR2 has not adopted yet. Absent is 404, which Terraform
 * treats as empty state.
 */
export async function getState(deps: Deps, key: string): Promise<Response> {
  const res = await deps.store.get(key);
  if (!res) return textResponse(404, "no state");
  return new Response(res.body, { status: 200, headers: { "content-type": "application/json" } });
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * True only when the push changes nothing AND history already records it: the bytes equal the live object
 * and the latest `put` version. A live object that is not recorded yet (a direct write, or an operation left
 * pending by a crash) is never skipped; the real `put` adopts or recovers it.
 */
async function isUnchanged(deps: Deps, key: string, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const [latest] = await deps.ver2.versions.list(key);
  if (!latest || latest.kind !== "put" || latest.sha256 !== (await sha256Hex(bytes))) return false;
  const live = await deps.store.get(key);
  if (!live) return false;
  return sameBytes(new Uint8Array(await new Response(live.body).arrayBuffer()), bytes);
}

export async function postState(deps: Deps, key: string, req: Request, lockIdParam: string | null): Promise<Response> {
  const refused = await guardWrite(deps, key, lockIdParam);
  if (refused) return refused;
  const tooLarge = () => textResponse(413, `state is larger than the ${deps.maxBodyBytes}-byte limit`);
  if (Number(req.headers.get("content-length") ?? "0") > deps.maxBodyBytes) return tooLarge();
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > deps.maxBodyBytes) return tooLarge();
  if (await isUnchanged(deps, key, bytes)) return ok();
  await deps.ver2.put(key, bytes, { headers: STATE_HEADERS });
  return ok();
}

/** A logical delete: history stays, so the state can be restored with `ver2 restore`. */
export async function deleteState(deps: Deps, key: string, lockIdParam: string | null): Promise<Response> {
  const refused = await guardWrite(deps, key, lockIdParam);
  if (refused) return refused;
  await deps.ver2.delete(key);
  return ok();
}
