import type { KeyPolicy, ObjectStore, Ver2 } from "@ver2/sdk";
import type { LockStore } from "./lock.js";

/** Everything the route handlers need, built once in `createHandler`. */
export interface Deps {
  ver2: Ver2;
  store: ObjectStore;
  locks: LockStore;
  /** Prepended to the state name to form the R2 key. */
  prefix: string;
  policy: KeyPolicy;
  maxBodyBytes: number;
}
