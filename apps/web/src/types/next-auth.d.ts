import type { DefaultSession } from "next-auth";

declare module "next-auth" {
  interface Session {
    /**
     * Row id of this browser session (gate 40). Present only on tokens issued
     * after per-session revocation shipped; an older token has no session to name
     * and is refused by the `jwt` callback.
     */
    sessionId?: string;
    user: { id: string } & DefaultSession["user"];
  }
}
