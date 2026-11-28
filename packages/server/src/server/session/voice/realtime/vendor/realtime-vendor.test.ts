import { describe, expect, it } from "vitest";
import { RealtimeVendorError, isRealtimeVendorError } from "./realtime-vendor.js";

describe("RealtimeVendorError", () => {
  it("carries the code, HTTP status and retry-after hint", () => {
    const cause = new Error("boom");
    const error = new RealtimeVendorError("rate_limited", "slow down", {
      httpStatus: 429,
      retryAfterMs: 7000,
      cause,
    });

    expect(isRealtimeVendorError(error)).toBe(true);
    expect(error).toMatchObject({
      name: "RealtimeVendorError",
      code: "rate_limited",
      message: "slow down",
      httpStatus: 429,
      retryAfterMs: 7000,
      cause,
    });
  });

  it("defaults the optional fields to null", () => {
    const error = new RealtimeVendorError("not_connected", "closed");

    expect(error.httpStatus).toBeNull();
    expect(error.retryAfterMs).toBeNull();
    expect(isRealtimeVendorError(new Error("plain"))).toBe(false);
  });
});
