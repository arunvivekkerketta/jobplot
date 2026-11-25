import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  changePassword: vi.fn(),
  requireUserRequest: vi.fn(),
}));

vi.mock("@/lib/guard", () => ({ requireUserRequest: state.requireUserRequest }));
vi.mock("@jobpilot/db", () => ({ changePassword: state.changePassword }));

import { POST } from "@/app/api/password/change/route";

function request(): Request {
  return new Request("http://localhost:3000/api/password/change", {
    method: "POST",
    headers: {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      "content-type": "application/json",
      "content-length": "70",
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
