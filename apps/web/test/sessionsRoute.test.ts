import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  requireUserRequest: vi.fn(),
  listSessions: vi.fn(),
  revokeSession: vi.fn(),
  writeAudit: vi.fn(),
}));

vi.mock("@/lib/guard", () => ({ requireUserRequest: state.requireUserRequest }));
vi.mock("@jobpilot/db", () => ({
  listSessions: state.listSessions,
  revokeSession: state.revokeSession,
  writeAudit: state.writeAudit,
}));

import { GET } from "@/app/api/sessions/route";
import { DELETE } from "@/app/api/sessions/[id]/route";

function request(method: string): Request {
  return new Request("http://localhost:3000/api/sessions", {
    method,
    headers: { host: "localhost:3000", origin: "http://localhost:3000" },
  });
}

function deletable(id: string): { params: Promise<{ id: string }> } {
  return { params: Promise.resolve({ id }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.requireUserRequest.mockResolvedValue({ userId: "user_1", sessionId: "sess_me" });
});

describe("GET /api/sessions: the owner's device list (gate 40)", () => {
  it("returns the caller's sessions with the current one marked, uncached", async () => {
    state.listSessions.mockResolvedValue([
      { id: "sess_me", current: true, state: "ACTIVE", ip: "203.0.113.5" },
      { id: "sess_other", current: false, state: "IDLE_EXPIRED", ip: "203.0.113.9" },
    ]);

    const response = await GET(request("GET"));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      sessions: [
        { id: "sess_me", current: true, state: "ACTIVE", ip: "203.0.113.5" },
        { id: "sess_other", current: false, state: "IDLE_EXPIRED", ip: "203.0.113.9" },
      ],
      currentSessionId: "sess_me",
    });
    expect(state.listSessions).toHaveBeenCalledWith({
      userId: "user_1",
      currentSessionId: "sess_me",
    });
  });

  it("passes a guard refusal straight through", async () => {
    state.requireUserRequest.mockResolvedValue(
      new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }),
    );

    const response = await GET(request("GET"));

    expect(response.status).toBe(401);
    expect(state.listSessions).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/sessions/:id: kill one device (gate 40)", () => {
  it("revokes another device of the caller and audits it", async () => {
    state.revokeSession.mockResolvedValue({
      id: "sess_other",
      revokedAt: new Date("2026-11-25T10:00:00.000Z"),
    });

    const response = await DELETE(request("DELETE"), deletable("sess_other"));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      id: "sess_other",
      revokedAt: "2026-11-25T10:00:00.000Z",
      self: false,
    });
    expect(state.revokeSession).toHaveBeenCalledWith({
      sessionId: "sess_other",
      userId: "user_1",
      reason: "user",
    });
    expect(state.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "auth.session.revoked",
        entityType: "Session",
        entityId: "sess_other",
        actorUserId: "user_1",
        payload: { self: false },
      }),
    );
  });

  it("marks revoking the caller's own session so the page can sign out", async () => {
    state.revokeSession.mockResolvedValue({
      id: "sess_me",
      revokedAt: new Date("2026-11-25T10:00:00.000Z"),
    });

    const response = await DELETE(request("DELETE"), deletable("sess_me"));

    await expect(response.json()).resolves.toMatchObject({ self: true });
    expect(state.writeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ payload: { self: true } }),
    );
  });

  it("answers 404 for an id this account does not own, without auditing", async () => {
    state.revokeSession.mockResolvedValue(null);

    const response = await DELETE(request("DELETE"), deletable("sess_stolen"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Unknown session" });
    expect(state.writeAudit).not.toHaveBeenCalled();
  });
});
