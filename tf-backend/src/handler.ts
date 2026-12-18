import { canonicalKey, createVer2, type KeyPolicy, type ObjectStore } from "@ver2/sdk";
import { type Credentials, isAuthorized } from "./auth.js";
import type { Deps } from "./deps.js";
import { errorResponse } from "./errors.js";
import { textResponse } from "./http.js";
import { LockStore } from "./lock.js";
import { handleLock, handleUnlock } from "./lock-handlers.js";
import { deleteState, getState, postState } from "./state.js";

export interface BackendOptions {
  store: ObjectStore;
  /** What Terraform must present as `username` / `password`. */
  credentials: Credentials;
  /** veR2's reserved prefix inside the bucket. Default ".ver2". */
  namespace?: string;
  /** Prepended to the state name to form the R2 key. Default "tfstate/". */
  prefix?: string;
  /** Reject state bodies larger than this. Default 64 MiB. */
  maxBodyBytes?: number;
  leaseMs?: number;
  now?: () => Date;
  /** One line per request: method, path, status. Never credentials, query strings or bodies. */
  log?: (line: string) => void;
}

export type Handler = (req: Request) => Promise<Response>;

const STATES = "/states/";

type Route = { name: string; lock: boolean };

/** `/states/<name>` is a state; `/states/<name>/lock` is its lock. A state therefore cannot be named `lock`. */
function route(pathname: string): Route | Response {
  if (!pathname.startsWith(STATES)) return textResponse(404, "not found");
  let rest: string;
  try {
    rest = decodeURIComponent(pathname.slice(STATES.length));
  } catch {
    return textResponse(400, "malformed percent-encoding in the state name");
  }
  const segments = rest.split("/");
  const lock = segments[segments.length - 1] === "lock";
  const name = lock ? segments.slice(0, -1).join("/") : rest;
  if (name === "") return textResponse(404, "not found");
  return { name, lock };
}

export function createHandler(options: BackendOptions): Handler {
  const namespace = options.namespace ?? ".ver2";
  const policy: KeyPolicy = { namespace };
  const deps: Deps = {
    ver2: createVer2({ store: options.store, namespace, leaseMs: options.leaseMs, now: options.now }),
    store: options.store,
    locks: new LockStore(options.store, namespace),
    prefix: options.prefix ?? "tfstate/",
    policy,
    maxBodyBytes: options.maxBodyBytes ?? 64 * 1024 * 1024,
  };

  async function dispatch(req: Request): Promise<Response> {
    // Authenticate before any storage I/O or body parsing.
    if (!(await isAuthorized(req, options.credentials))) {
      return textResponse(401, "authentication required", { "www-authenticate": 'Basic realm="ver2-tf-backend", charset="UTF-8"' });
    }
    const url = new URL(req.url);
    const target = route(url.pathname);
    if (target instanceof Response) return target;
    // Full key policy (NFC, no dot segments, no control characters, not inside the namespace) before any I/O.
    const key = canonicalKey(deps.prefix + target.name, policy);

    if (target.lock) {
      if (req.method === "LOCK") return handleLock(deps, key, req);
      if (req.method === "UNLOCK") return handleUnlock(deps, key, req);
      return textResponse(405, "use LOCK or UNLOCK", { allow: "LOCK, UNLOCK" });
    }
    const lockIdParam = url.searchParams.get("ID");
    switch (req.method) {
      case "GET":
        return getState(deps, key);
      case "POST":
        return postState(deps, key, req, lockIdParam);
      case "DELETE":
        return deleteState(deps, key, lockIdParam);
      default:
        return textResponse(405, "use GET, POST or DELETE", { allow: "GET, POST, DELETE" });
    }
  }

  return async (req) => {
    let res: Response;
    try {
      res = await dispatch(req);
    } catch (e) {
      res = errorResponse(e);
    }
    options.log?.(`${req.method} ${new URL(req.url).pathname} ${res.status}`);
    return res;
  };
}
