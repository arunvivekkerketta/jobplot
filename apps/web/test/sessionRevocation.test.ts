import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  config: null as unknown,
  signInWithPassword: vi.fn(),
  createSession: vi.fn(),
  readSession: vi.fn(),
  touchSession: vi.fn(),
}));

vi.mock("next-auth", () => ({
  default: (config: unknown) => {
    state.config = config;
    return { handlers: {}, auth: async () => null, signIn: async () => undefined, signOut: async () => undefined };
  },
}));

vi.mock("@jobpilot/db", () => ({
  // Gate 37: sign-in is one atomic call in the data layer; the route only maps
  // its result onto the Auth.js user.
  signInWithPassword: state.signInWithPassword,
  // Gate 40: each sign-in opens a session row and every read checks it.
  createSession: state.createSession,
  // Gate 44: the session's state and the account's version come from one lookup,
  // so the read no longer reaches for the user row itself.
  readSession: state.readSession,
  touchSession: state.touchSession,
}));

import "@/auth";

interface CapturedConfig {
  callbacks: {
    jwt: (input: {
      token: Record<string, unknown>;
      user?: Record<string, unknown>;
    }) => Promise<Record<string, unknown> | null>;
    session: (input: {
      session: Record<string, unknown> & { user: Record<string, unknown> };
      token: Record<string, unknown>;
    }) => Promise<Record<string, unknown>>;
  };
  providers: Array<{
    // `Credentials(config)` returns the provider shell with a placeholder
    // `authorize`; the handler the app supplies lives under `options`.
    options?: {
      authorize?: (
        credentials: Record<string, unknown>,
        request: Request,
      ) => Promise<Record<string, unknown> | null>;
    };
  }>;
}

function jwtCallback() {
  return (state.config as CapturedConfig).callbacks.jwt;
}

function sessionCallback() {
  return (state.config as CapturedConfig).callbacks.session;
}

function authorize() {
  const provider = (state.config as CapturedConfig).providers[0];
  const handler = provider?.options?.authorize;
  if (!handler) {
    throw new Error("the credentials provider registered no authorize handler");
  }
  return handler;
}

function signInRequest(): Request {
  return new Request("http://localhost:3000/api/auth/callback/credentials", {
    method: "POST",
    headers: {
      "user-agent": "Mozilla/5.0 Chrome/140 Windows",
      "x-forwarded-for": "203.0.113.5",
    },
  });
}

const ACTIVE_TOKEN = { uid: "user_1", sv: 4, sid: "sess_1" };

beforeEach(() => {
  state.signInWithPassword.mockReset();
  state.createSession.mockReset();
  state.readSession.mockReset();
  state.touchSession.mockReset();
});

describe("gate 40: a token names one session, and every read checks it", () => {
  it("stamps the account, the version and the session id into a new token", async () => {
    const token = await jwtCallback()({
      token: { sub: "user_1" },
      user: {
        id: "user_1",
        email: "owner@jobpilot.test",
        sessionVersion: 4,
        sessionId: "sess_1",
      },
    });

    expect(token).toMatchObject({ uid: "user_1", sv: 4, sid: "sess_1" });
    // Sign-in does not look the session up: it was just created.
    expect(state.readSession).not.toHaveBeenCalled();
  });

  it("accepts an active session and moves its idle clock", async () => {
    state.readSession.mockResolvedValue({ state: "ACTIVE", sessionVersion: 4 });
    state.touchSession.mockResolvedValue(true);

    const token = await jwtCallback()({ token: { ...ACTIVE_TOKEN } });

    expect(token).not.toBeNull();
    // Gate 44: one lookup answers the state and the version together.
    expect(state.readSession).toHaveBeenCalledTimes(1);
    expect(state.readSession).toHaveBeenCalledWith({ sessionId: "sess_1", userId: "user_1" });
    expect(state.touchSession).toHaveBeenCalledWith({ sessionId: "sess_1", userId: "user_1" });
  });

  it("refuses a revoked, idle or expired session even with a valid JWT", async () => {
    for (const status of ["REVOKED", "IDLE_EXPIRED", "ABSOLUTE_EXPIRED"] as const) {
      state.readSession.mockResolvedValue({ state: status, sessionVersion: 4 });
      await expect(jwtCallback()({ token: { ...ACTIVE_TOKEN } })).resolves.toBeNull();
    }

    // A refused read never writes.
    expect(state.touchSession).not.toHaveBeenCalled();
  });

  it("refuses a session id that is not this account's, exactly like an unknown one", async () => {
    state.readSession.mockResolvedValue(null);

    await expect(jwtCallback()({ token: { ...ACTIVE_TOKEN } })).resolves.toBeNull();
    expect(state.touchSession).not.toHaveBeenCalled();
  });

  it("refuses a token issued before per-device revocation existed", async () => {
    // Gate 40 ships with a one-time sign-in: a token with no session row has no
    // device to check and cannot be revoked individually.
    await expect(jwtCallback()({ token: { uid: "user_1", sv: 4 } })).resolves.toBeNull();
    expect(state.readSession).not.toHaveBeenCalled();
  });

  it("refuses a token that names no account", async () => {
    await expect(jwtCallback()({ token: { sv: 4, sid: "sess_1" } })).resolves.toBeNull();
    expect(state.readSession).not.toHaveBeenCalled();
  });

  it("still invalidates a token after a password change bumps the version", async () => {
    state.readSession.mockResolvedValue({ state: "ACTIVE", sessionVersion: 5 });

    await expect(jwtCallback()({ token: { ...ACTIVE_TOKEN } })).resolves.toBeNull();
    // The session is alive but the token is stale: nothing should be written for it.
    expect(state.touchSession).not.toHaveBeenCalled();
  });

  it("still invalidates a token whose account no longer exists", async () => {
    // The lookup joins the account in, so a missing user answers like no session:
    // there is no version to match the token against.
    state.readSession.mockResolvedValue(null);

    await expect(jwtCallback()({ token: { ...ACTIVE_TOKEN } })).resolves.toBeNull();
    expect(state.touchSession).not.toHaveBeenCalled();
  });

  it("treats a pre-versioning token as version 0 so existing sign-ins survive", async () => {
    state.readSession.mockResolvedValue({ state: "ACTIVE", sessionVersion: 0 });
    state.touchSession.mockResolvedValue(false);

    await expect(
      jwtCallback()({ token: { uid: "user_1", sid: "sess_1" } }),
    ).resolves.not.toBeNull();
  });

  it("exposes the session id to the app, not just to the token", async () => {
    const session = await sessionCallback()({
      session: { user: { email: "owner@jobpilot.test" }, expires: "2026-11-26" },
      token: { uid: "user_1", sid: "sess_1" },
    });

    expect(session).toMatchObject({ sessionId: "sess_1", user: { id: "user_1" } });
  });
});

describe("sign-in is one atomic check (gate 37)", () => {
  it("maps an accepted password onto the Auth.js user and opens a session", async () => {
    state.signInWithPassword.mockResolvedValue({
      status: "OK",
      user: { id: "user_1", email: "owner@jobpilot.test", sessionVersion: 2 },
    });
    state.createSession.mockResolvedValue({
      id: "sess_1",
      expiresAt: new Date("2026-11-25T20:00:00.000Z"),
    });

    await expect(
      authorize()({ email: "  Owner@JobPilot.test ", password: "correct-password" }, signInRequest()),
    ).resolves.toEqual({
      id: "user_1",
      email: "owner@jobpilot.test",
      name: "owner@jobpilot.test",
      sessionVersion: 2,
      sessionId: "sess_1",
    });
    expect(state.signInWithPassword).toHaveBeenCalledWith({
      email: "owner@jobpilot.test",
      password: "correct-password",
      // Gate 41: the request's address reaches the throttle.
      ip: "203.0.113.5",
    });
    // The device list needs the address and the browser the sign-in came from.
    expect(state.createSession).toHaveBeenCalledWith({
      userId: "user_1",
      ip: "203.0.113.5",
      userAgent: "Mozilla/5.0 Chrome/140 Windows",
    });
  });

  it("refuses a wrong password and a locked address alike, opening no session", async () => {
    state.signInWithPassword.mockResolvedValue({ status: "WRONG_PASSWORD" });
    await expect(
      authorize()({ email: "owner@jobpilot.test", password: "nope" }, signInRequest()),
    ).resolves.toBeNull();

    state.signInWithPassword.mockResolvedValue({ status: "LOCKED" });
    await expect(
      authorize()({ email: "owner@jobpilot.test", password: "nope" }, signInRequest()),
    ).resolves.toBeNull();

    expect(state.createSession).not.toHaveBeenCalled();
  });

  it("refuses credentials that are not strings without touching the database", async () => {
    await expect(
      authorize()({ email: "owner@jobpilot.test" }, signInRequest()),
    ).resolves.toBeNull();
    expect(state.signInWithPassword).not.toHaveBeenCalled();
    expect(state.createSession).not.toHaveBeenCalled();
  });
});
