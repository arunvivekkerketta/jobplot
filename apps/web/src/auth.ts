import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { prisma, signInWithPassword } from "@jobpilot/db";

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
      async authorize(credentials) {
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
        const result = await signInWithPassword({ email, password });
        if (result.status !== "OK") return null;

        return {
          id: result.user.id,
          email: result.user.email,
          name: result.user.email,
          sessionVersion: result.user.sessionVersion,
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
        return token;
      }

      const uid = typeof token.uid === "string" ? token.uid : null;
      // A token this stack did not issue cannot name an account.
      if (!uid) return null;

      // JWTs are stateless, so the only way to revoke one is to ask the database
      // on every session read. Returning null makes Auth.js clear the cookie and
      // answer with no session (server-side revocation, not a client hint).
      const current = await prisma.user.findUnique({
        where: { id: uid },
        select: { sessionVersion: true },
      });
      const version = typeof token.sv === "number" ? token.sv : 0;
      if (!current || current.sessionVersion !== version) return null;
      return token;
    },
    async session({ session, token }) {
      if (token.uid) session.user.id = String(token.uid);
      return session;
    },
  },
});
