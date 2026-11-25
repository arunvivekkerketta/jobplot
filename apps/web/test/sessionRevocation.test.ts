import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  config: null as unknown,
  findUnique: vi.fn(),
  signInWithPassword: vi.fn(),
}));

vi.mock("next-auth", () => ({
  default: (config: unknown) => {
    state.config = config;
    return { handlers: {}, auth: async () => null, signIn: async () => undefined, signOut: async () => undefined };
  },
}));

vi.mock("@jobpilot/db", () => ({
  prisma: { user: { findUnique: state.findUnique } },
  // Gate 37: sign-in is one atomic call in the data layer; the route only maps
  // its result onto the Auth.js user.
  signInWithPassword: state.signInWithPassword,
}));

import "@/auth";

interface CapturedConfig {
  callbacks: {
    jwt: (input: {
      token: Record<string, unknown>;
      user?: Record<string, unknown>;
    }) => Promise<Record<string, unknown> | null>;
  };
  providers: Array<{
    // `Credentials(config)` returns the provider shell with a placeholder
    // `authorize`; the handler the app supplies lives under `options`.
    options?: {
      authorize?: (
        credentials: Record<string, unknown>,
        request: unknown,
      ) => Promise<Record<string, unknown> | null>;
    };
  }>;
}

function jwtCallback() {
  return (state.config as CapturedConfig).callbacks.jwt;
}

describe("server-side session revocation", () => {
  beforeEach(() => {
    state.findUnique.mockReset();
  });

  it("stamps the current session version into a newly signed-in token", async () => {
    const token = await jwtCallback()({
      token: { sub: "user_1" },
      user: { id: "user_1", email: "owner@jobpilot.test", sessionVersion: 4 },
    });

    expect(token).toMatchObject({ uid: "user_1", sv: 4 });
    expect(state.findUnique).not.toHaveBeenCalled();
  });

  it("accepts a token whose version still matches the account", async () => {
    state.findUnique.mockResolvedValue({ sessionVersion: 4 });

    const token = await jwtCallback()({ token: { uid: "user_1", sv: 4 } });

    expect(token).not.toBeNull();
    expect(state.findUnique).toHaveBeenCalledWith({
      where: { id: "user_1" },
      select: { sessionVersion: true },
    });
  });

  it("invalidates a token after a password change bumps the version", async () => {
    state.findUnique.mockResolvedValue({ sessionVersion: 5 });

    await expect(jwtCallback()({ token: { uid: "user_1", sv: 4 } })).resolves.toBeNull();
  });

  it("invalidates a token whose account no longer exists", async () => {
    state.findUnique.mockResolvedValue(null);

    await expect(jwtCallback()({ token: { uid: "user_1", sv: 4 } })).resolves.toBeNull();
  });

  it("invalidates a token that names no account", async () => {
    await expect(jwtCallback()({ token: { sv: 4 } })).resolves.toBeNull();
    expect(state.findUnique).not.toHaveBeenCalled();
  });

  it("treats a pre-versioning token as version 0 so existing sign-ins survive deploy", async () => {
    state.findUnique.mockResolvedValue({ sessionVersion: 0 });

    await expect(jwtCallback()({ token: { uid: "user_1" } })).resolves.not.toBeNull();
  });
});

describe("sign-in is one atomic check (gate 37)", () => {
  function authorize() {
    const provider = (state.config as CapturedConfig).providers[0];
    const handler = provider?.options?.authorize;
    if (!handler) {
      throw new Error("the credentials provider registered no authorize handler");
    }
    return handler;
  }

  beforeEach(() => {
    state.signInWithPassword.mockReset();
  });

  it("maps an accepted password onto the Auth.js user, version included", async () => {
    state.signInWithPassword.mockResolvedValue({
      status: "OK",
      user: { id: "user_1", email: "owner@jobpilot.test", sessionVersion: 2 },
    });

    await expect(
      authorize()({ email: "  Owner@JobPilot.test ", password: "correct-password" }, {}),
    ).resolves.toEqual({
      id: "user_1",
      email: "owner@jobpilot.test",
      name: "owner@jobpilot.test",
      sessionVersion: 2,
    });
    expect(state.signInWithPassword).toHaveBeenCalledWith({
      email: "owner@jobpilot.test",
      password: "correct-password",
    });
  });

  it("refuses a wrong password and a locked address alike", async () => {
    state.signInWithPassword.mockResolvedValue({ status: "WRONG_PASSWORD" });
    await expect(
      authorize()({ email: "owner@jobpilot.test", password: "nope" }, {}),
    ).resolves.toBeNull();

    state.signInWithPassword.mockResolvedValue({ status: "LOCKED" });
    await expect(
      authorize()({ email: "owner@jobpilot.test", password: "nope" }, {}),
    ).resolves.toBeNull();
  });

  it("refuses credentials that are not strings without touching the database", async () => {
    await expect(authorize()({ email: "owner@jobpilot.test" }, {})).resolves.toBeNull();
    expect(state.signInWithPassword).not.toHaveBeenCalled();
  });
});
