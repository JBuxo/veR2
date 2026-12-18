import type { Deps } from "./deps.js";
import { jsonResponse, ok, textResponse } from "./http.js";
import { lockId } from "./lock.js";

export async function handleLock(deps: Deps, key: string, req: Request): Promise<Response> {
  const info = await req.text();
  if (lockId(info) === null) return textResponse(400, "lock info must be a JSON object with a non-empty string ID");
  const result = await deps.locks.acquire(key, info);
  // Terraform reads the existing lock's info from a 423 body to tell the user who holds it.
  return result.acquired ? ok() : jsonResponse(423, result.held);
}

export async function handleUnlock(deps: Deps, key: string, req: Request): Promise<Response> {
  const body = await req.text();
  // An empty body is `terraform force-unlock`: the client keeps no lock info in a fresh process.
  const id = body.trim() === "" ? null : lockId(body);
  if (body.trim() !== "" && id === null) return textResponse(400, "lock info must be a JSON object with a non-empty string ID");
  const result = await deps.locks.release(key, id);
  return result.released ? ok() : jsonResponse(409, result.held);
}

/**
 * Refuse a state write that does not hold the lock. Returns the refusal, or null when the write may go ahead.
 * Terraform sends the lock ID as `?ID=` on POST and DELETE only while it holds a lock.
 */
export async function guardWrite(deps: Deps, key: string, id: string | null): Promise<Response | null> {
  const held = await deps.locks.read(key);
  if (held === null) {
    if (id === null) return null; // `-lock=false`
    // The run believes it holds a lock that is gone: it was force-unlocked and another run may have started.
    return textResponse(409, "the lock this run held no longer exists; refusing to write state");
  }
  return lockId(held) === id ? null : jsonResponse(423, held);
}
