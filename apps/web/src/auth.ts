import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import {
  createSession,
  readSession,
  signInWithPassword,
  touchSession,
} from "@jobpilot/db";
import { clientIp } from "@/lib/client-ip";

export const { handlers, auth, signIn, signOut } = NextAuth({
  trustHost: true,
  session: {
    strategy: "jwt",
    maxAge: 8 * 60 * 60, // 8 hour idle/session window
  },
  pages: {
    signIn: "/login",
  },
  providers: [
    Credentials({
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials, request) {
        const rawEmail = credentials?.email;
        const password = credentials?.password;
        if (typeof rawEmail !== "string" || typeof password !== "string") return null;
        // Addresses are stored lowercase, so a differently cased sign-in must
        // still find the account.
        const email = rawEmail.trim().toLowerCase();

        // Gate 37: the failure count, the password check and the recorded
        // attempt happen in one serialized transaction inside the data layer, so
        // a burst of parallel sign-ins cannot exceed the five-attempt cap. The
        // lockout policy itself still lives in core.
        // Gate 41: the address is part of the throttle, so one source cannot
        // spend this account's failure budget and lock its owner out.
        const result = await signInWithPassword({
          email,
          password,
          ip: clientIp(request),
        });
        if (result.status !== "OK") return null;

        // Gate 40: this sign-in becomes its own row, so the owner can revoke this
        // device later without touching the others. The address and user agent are
        // what the device list shows.
        const session = await createSession({
          userId: result.user.id,
          ip: clientIp(request),
          userAgent: request.headers.get("user-agent"),
        });

        return {
          id: result.user.id,
          email: result.user.email,
          name: result.user.email,
          sessionVersion: result.user.sessionVersion,
          sessionId: session.id,
        };
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.uid = user.id;
        // The version this token is signed with. A password change or reset
        // bumps the stored value, and the next read below rejects this token.
        token.sv = (user as { sessionVersion?: number }).sessionVersion ?? 0;
        // The session row this token belongs to (gate 40).
        token.sid = (user as { sessionId?: string }).sessionId ?? null;
        return token;
      }

      const uid = typeof token.uid === "string" ? token.uid : null;
      const sid = typeof token.sid === "string" ? token.sid : null;
      // A token this stack did not issue cannot name an account, and a token from
      // before per-session revocation names no device that could be checked.
      if (!uid || !sid) return null;

      // Per-device revocation, both timeouts and the account's session version are
      // enforced here, on every read, so a killed device or a bumped version stops
      // working immediately instead of when its JWT happens to expire. Gate 44:
      // that is one lookup — the session row and the account's version come from a
      // single statement — instead of a status read, a version read and a touch
      // read per request.
      //
      // Returning null makes Auth.js clear the cookie and answer with no session
      // (server-side revocation, not a client hint).
      const check = await readSession({ sessionId: sid, userId: uid });
      if (!check || check.state !== "ACTIVE") return null;

      const version = typeof token.sv === "number" ? token.sv : 0;
      if (check.sessionVersion !== version) return null;

      // Only an accepted read moves the idle clock, and that is one conditional
      // update: nothing is written when the row was already seen this minute.
      await touchSession({ sessionId: sid, userId: uid });
      return token;
    },
    async session({ session, token }) {
      if (token.uid) session.user.id = String(token.uid);
      if (typeof token.sid === "string") session.sessionId = token.sid;
      return session;
    },
  },
});
