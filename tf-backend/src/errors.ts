import { StorageError, toPublicError, Ver2Error } from "@ver2/sdk";
import { textResponse } from "./http.js";

const RETRY = { "retry-after": "2" };

/**
 * Map anything thrown below the handler to an HTTP response. Terraform retries 5xx a few times, so only
 * failures that can clear on their own are 503; an unsettled operation is a hard 500 that needs a human.
 */
export function errorResponse(e: unknown): Response {
  const err = toPublicError(e);
  if (err instanceof StorageError && err.retryable) {
    return textResponse(503, "storage is busy or unavailable; retry", RETRY);
  }
  if (err instanceof Ver2Error) {
    switch (err.code) {
      case "INVALID_KEY":
        return textResponse(400, err.message);
      case "CONCURRENCY_CONFLICT":
        return textResponse(503, err.message, RETRY);
      // These messages are written by veR2 and say what to do; they carry no credentials.
      case "OPERATION_INCOMPLETE":
      case "MANIFEST_INVALID":
      case "INTEGRITY_CHECK_FAILED":
        return textResponse(500, err.message);
    }
  }
  return textResponse(500, "internal error");
}
