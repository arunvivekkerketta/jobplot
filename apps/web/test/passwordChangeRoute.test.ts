import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  changePassword: vi.fn(),
  requireUserRequest: vi.fn(),
  notifyStepUpThrottled: vi.fn(),
}));

vi.mock("@/lib/guard", () => ({ requireUserRequest: state.requireUserRequest }));
vi.mock("@jobpilot/db", () => ({ changePassword: state.changePassword, writeAudit: vi.fn() }));
// The route shares the step-up refusal with the step-up gate, which notifies the
// owner (gate 45); the delivery is not what this file is testing.
vi.mock("@jobpilot/autopilot", () => ({
  notifyStepUpThrottled: state.notifyStepUpThrottled,
}));

import { POST } from "@/app/api/password/change/route";

function request(): Request {
  return new Request("http://localhost:3000/api/password/change", {
    method: "POST",
    headers: {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      "content-type": "application/json",
      "content-length": "70",
      "x-forwarded-for": "203.0.113.7",
    },
    body: JSON.stringify({
      currentPassword: "the-current-password",
      newPassword: "a-brand-new-password",
    }),
  });
}

describe("POST /api/password/change maps the lockout to 429", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.requireUserRequest.mockResolvedValue({ userId: "user_1" });
    state.notifyStepUpThrottled.mockResolvedValue(undefined);
  });

  it("throttles the change on this session and address, not only the account", async () => {
    state.changePassword.mockResolvedValue({
      status: "THROTTLED",
      scope: "SESSION",
      retryAfterSeconds: 15 * 60,
    });

    const response = await POST(request());

    // The address and the session cookie hash reach the throttle (gates 47/48).
    expect(state.changePassword).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: "unattributed", ip: "203.0.113.7" }),
    );
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe(String(15 * 60));
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "Too many failed attempts in this session. Sign in again or try later.",
    });
    // The owner is told, exactly as a throttled step-up tells them.
    expect(state.notifyStepUpThrottled).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "SESSION", retryAfterMinutes: 15 }),
      expect.anything(),
    );
  });

  it("answers 429 with Retry-After when re-authentication is locked", async () => {
    state.changePassword.mockResolvedValue({ status: "LOCKED" });

    const response = await POST(request());

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe(String(15 * 60));
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "Too many failed attempts. Try again later.",
    });
  });

  it("answers 403 for a wrong current password and 200 when it succeeds", async () => {
    state.changePassword.mockResolvedValue({ status: "WRONG_PASSWORD" });
    expect((await POST(request())).status).toBe(403);

    state.changePassword.mockResolvedValue({ status: "UPDATED", sessionVersion: 2 });
    expect((await POST(request())).status).toBe(200);
  });
});
