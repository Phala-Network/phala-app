import assert from "node:assert/strict";
import { test } from "node:test";
import { ServiceError } from "../src/shared/lib/error-message.ts";
import { unavailableState } from "../src/shared/lib/protection.ts";

test("an unreadable state gives the service's reason with its code, or that it is unavailable", () => {
  const code = { code: "serviceNotRunning" };
  const known = unavailableState(new ServiceError("The service is restarting.", code));
  assert.deepEqual([known.error, known.errorCode], ["The service is restarting.", code]);
  // A reason without a code must not keep the other text's code.
  assert.equal(unavailableState(new ServiceError("Old service")).errorCode, undefined);
  assert.equal(unavailableState(new TypeError("Failed to fetch")).error, "The background service is unavailable.");
});
