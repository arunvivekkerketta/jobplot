import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  reauthenticate: vi.fn(),
  requireUserRequest: vi.fn(),
  settingsUpsert: vi.fn(),
  settingsUpdate: vi.fn(),
  writeAudit: vi.fn(),
  updatePortal: vi.fn(),
  notifyStepUpThrottled: vi.fn(),
}));

vi.mock("@/lib/guard", () => ({ requireUserRequest: state.requireUserRequest }));
vi.mock("@/lib/in-process-worker", () => ({ ensureInProcessRunWorker: vi.fn() }));
vi.mock("@/lib/cron-secret", () => ({
  isCronRequest: vi.fn(() => false),
  readCronSecret: vi.fn(() => null),
}));
vi.mock("@jobpilot/autopilot/queue", () => ({ enqueueAutopilotRun: vi.fn() }));
vi.mock("@jobpilot/autopilot", () => ({
  BrowserUnavailableError: class BrowserUnavailableError extends Error {},
  loadAutopilotStatus: vi.fn(),
  runScheduledTick: vi.fn(),
  updatePortal: state.updatePortal,
  // Gate 45: a throttled step-up tells the owner.
  notifyStepUpThrottled: state.notifyStepUpThrottled,
}));
vi.mock("@jobpilot/db", () => ({
  reauthenticate: state.reauthenticate,
  createAutopilotRun: vi.fn(),
  failAutopilotRun: vi.fn(),
  writeAudit: state.writeAudit,
  prisma: { settings: { upsert: state.settingsUpsert, update: state.settingsUpdate } },
}));

import { PUT as updateSettings } from "@/app/api/settings/route";
import { POST as autopilotAction } from "@/app/api/autopilot/route";

function request(path: string, body: unknown): Request {
  return new Request(`http://localhost:3000${path}`, {
    method: "POST",
    headers: { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.requireUserRequest.mockResolvedValue({ userId: "user_1" });
  state.settingsUpsert.mockResolvedValue({
    userId: "user_1",
    mode: "COPILOT",
    allowSubmit: false,
  });
  state.settingsUpdate.mockResolvedValue({ userId: "user_1" });
  state.updatePortal.mockResolvedValue({ ok: true, portal: "manual", unlocked: true });
});

describe("settings step-up", () => {
  it("refuses to enable allowSubmit without the current password", async () => {
    const response = await updateSettings(
      request("/api/settings", { allowSubmit: true }),
    );
    expect(response.status).toBe(403);
    expect(state.reauthenticate).not.toHaveBeenCalled();
    expect(state.settingsUpdate).not.toHaveBeenCalled();
  });

  it("refuses a wrong password and a locked account", async () => {
    state.reauthenticate.mockResolvedValueOnce({ status: "WRONG_PASSWORD" });
    const wrong = await updateSettings(
      request("/api/settings", { allowSubmit: true, currentPassword: "nope" }),
    );
    expect(wrong.status).toBe(403);
    expect(state.settingsUpdate).not.toHaveBeenCalled();

    state.reauthenticate.mockResolvedValueOnce({ status: "LOCKED" });
    const locked = await updateSettings(
      request("/api/settings", { allowSubmit: true, currentPassword: "nope" }),
    );
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBe(String(15 * 60));
  });

  it("applies the change after a correct password and never stores it", async () => {
    state.reauthenticate.mockResolvedValue({ status: "OK" });
    const response = await updateSettings(
      request("/api/settings", { allowSubmit: true, currentPassword: "correct" }),
    );
    expect(response.status).toBe(200);
    expect(state.settingsUpdate).toHaveBeenCalledWith({
      where: { userId: "user_1" },
      data: { allowSubmit: true },
    });
  });

  it("answers 429 for a throttled session or address, and writes nothing", async () => {
    // Gate 45: the notification records its delivery attempt through this audit
    // callback, which is the same writeAudit the route uses.
    state.notifyStepUpThrottled.mockImplementation(
      async (_input: unknown, deps: { audit: (p: Record<string, unknown>) => Promise<void> }) =>
        deps.audit({ delivered: false, reason: "NOT_CONFIGURED", code: "STEP_UP_THROTTLED_SESSION" }),
    );
    state.reauthenticate.mockResolvedValueOnce({
      status: "THROTTLED",
      scope: "SESSION",
      retryAfterSeconds: 900,
    });
    const sessionThrottled = await updateSettings(
      request("/api/settings", { allowSubmit: true, currentPassword: "nope" }),
    );
    expect(sessionThrottled.status).toBe(429);
    expect(sessionThrottled.headers.get("retry-after")).toBe("900");
    expect(sessionThrottled.headers.get("cache-control")).toBe("no-store");
    expect(state.settingsUpdate).not.toHaveBeenCalled();

    // Gate 45: the owner is told, with the scope and the wait, not with an address.
    expect(state.notifyStepUpThrottled).toHaveBeenCalledWith(
      { scope: "SESSION", retryAfterMinutes: 15 },
      { audit: expect.any(Function) },
    );
    expect(state.writeAudit).toHaveBeenCalledWith({
      actor: "SYSTEM",
      action: "auth.reauthenticate.notified",
      entityType: "User",
      entityId: "user_1",
      actorUserId: "user_1",
      payload: { delivered: false, reason: "NOT_CONFIGURED", code: "STEP_UP_THROTTLED_SESSION" },
    });

    state.reauthenticate.mockResolvedValueOnce({
      status: "THROTTLED",
      scope: "IP",
      retryAfterSeconds: 900,
    });
    const ipThrottled = await autopilotAction(
      request("/api/autopilot", {
        action: "unlock",
        portal: "manual",
        currentPassword: "nope",
      }),
    );
    expect(ipThrottled.status).toBe(429);
    expect(ipThrottled.headers.get("retry-after")).toBe("900");
    expect(state.updatePortal).not.toHaveBeenCalled();
    expect(state.notifyStepUpThrottled).toHaveBeenLastCalledWith(
      { scope: "IP", retryAfterMinutes: 15 },
      { audit: expect.any(Function) },
    );
  });

  it("does not notify the owner for a wrong password or an account lock", async () => {
    // Only the two step-up throttles mean "somebody is holding this session"; a
    // single wrong password and the account lock already have their own answers.
    state.reauthenticate.mockResolvedValueOnce({ status: "WRONG_PASSWORD" });
    await updateSettings(
      request("/api/settings", { allowSubmit: true, currentPassword: "nope" }),
    );
    state.reauthenticate.mockResolvedValueOnce({ status: "LOCKED" });
    await updateSettings(
      request("/api/settings", { allowSubmit: true, currentPassword: "nope" }),
    );

    expect(state.notifyStepUpThrottled).not.toHaveBeenCalled();
  });

  it("still refuses with 429 when the notification itself fails", async () => {
    state.notifyStepUpThrottled.mockRejectedValueOnce(new Error("audit unavailable"));
    state.reauthenticate.mockResolvedValueOnce({
      status: "THROTTLED",
      scope: "SESSION",
      retryAfterSeconds: 900,
    });

    const response = await updateSettings(
      request("/api/settings", { allowSubmit: true, currentPassword: "nope" }),
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("900");
    expect(state.settingsUpdate).not.toHaveBeenCalled();
  });

  it("passes a hashed session key and the client address into the check", async () => {
    state.reauthenticate.mockResolvedValue({ status: "OK" });
    const response = await updateSettings(
      new Request("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          "content-type": "application/json",
          // The left-most hop is the client; the right one was added by a proxy.
          "x-forwarded-for": "203.0.113.5, 10.0.0.1",
          cookie: "authjs.session-token=session-cookie-value",
        },
        body: JSON.stringify({ allowSubmit: true, currentPassword: "correct" }),
      }),
    );
    expect(response.status).toBe(200);
    expect(state.reauthenticate).toHaveBeenCalledWith({
      userId: "user_1",
      password: "correct",
      // Only the hash is handed to the data layer, never the cookie.
      sessionKey: createHash("sha256").update("session-cookie-value", "utf8").digest("hex"),
      ip: "203.0.113.5",
    });
  });

  it("passes null, not a shared 'unknown' bucket, when no address header is present", async () => {
    state.reauthenticate.mockResolvedValue({ status: "OK" });
    const response = await updateSettings(
      new Request("http://localhost:3000/api/settings", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          "content-type": "application/json",
          cookie: "authjs.session-token=session-cookie-value",
        },
        body: JSON.stringify({ allowSubmit: true, currentPassword: "correct" }),
      }),
    );

    expect(response.status).toBe(200);
    // Gate 47: no address means no address dimension. A literal spelling this out
    // would put every header-less caller in one allowance.
    expect(state.reauthenticate).toHaveBeenCalledWith(
      expect.objectContaining({ ip: null }),
    );
  });

  it("requires step-up for AUTOPILOT but not for safety-off changes", async () => {
    const auto = await updateSettings(request("/api/settings", { mode: "AUTOPILOT" }));
    expect(auto.status).toBe(403);

    state.settingsUpsert.mockResolvedValue({ mode: "AUTOPILOT", allowSubmit: true });
    const off = await updateSettings(
      request("/api/settings", { allowSubmit: false, mode: "COPILOT" }),
    );
    expect(off.status).toBe(200);
    expect(state.reauthenticate).not.toHaveBeenCalled();
  });
});

describe("portal unlock step-up", () => {
  it("requires a password to unlock but not to lock", async () => {
    const missing = await autopilotAction(
      request("/api/autopilot", { action: "unlock", portal: "manual" }),
    );
    expect(missing.status).toBe(422);
    expect(state.updatePortal).not.toHaveBeenCalled();

    state.reauthenticate.mockResolvedValueOnce({ status: "WRONG_PASSWORD" });
    const wrong = await autopilotAction(
      request("/api/autopilot", {
        action: "unlock",
        portal: "manual",
        currentPassword: "nope",
      }),
    );
    expect(wrong.status).toBe(403);
    expect(state.updatePortal).not.toHaveBeenCalled();

    state.reauthenticate.mockResolvedValueOnce({ status: "OK" });
    const unlocked = await autopilotAction(
      request("/api/autopilot", {
        action: "unlock",
        portal: "manual",
        currentPassword: "correct",
      }),
    );
    expect(unlocked.status).toBe(200);
    expect(state.updatePortal).toHaveBeenCalledWith("user_1", "manual", true);

    const locked = await autopilotAction(
      request("/api/autopilot", { action: "lock", portal: "manual" }),
    );
    expect(locked.status).toBe(200);
    expect(state.updatePortal).toHaveBeenCalledWith("user_1", "manual", false);
  });
});
