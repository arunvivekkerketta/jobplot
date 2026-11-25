/**
 * The one shape a "a human is needed" notification may take (I5/I7).
 *
 * Only the posting, the portal and the reason code may travel: never an answer,
 * a resume paragraph, an email address or a phone number.
 */
export interface NotifyMessage {
  title: string;
  body: string;
}

export interface NotifyInput {
  title: string;
  company?: string;
  portal: string;
  reason: string;
}

export function formatHumanNeeded(input: NotifyInput): NotifyMessage {
  const posting = input.company ? `${input.title} at ${input.company}` : input.title;
  return {
    title: `JobPilot needs you (${input.reason})`,
    body: `${posting} on ${input.portal} stopped: ${input.reason}. Open JobPilot to continue.`,
  };
}

/** Which of the two step-up limits refused the attempt (gate 39). */
export type StepUpThrottledScope = "SESSION" | "IP";

export interface StepUpThrottledAlert {
  scope: StepUpThrottledScope;
  retryAfterMinutes: number;
}

/**
 * The message an owner gets when a step-up hit a throttle (gate 45).
 *
 * A stolen cookie could previously spend three wrong passwords here and be
 * silently refused afterwards: the attempt was audited, but only for whoever reads
 * the audit page, and the owner is exactly the person who is not looking. This is
 * the signal that something is holding their session.
 *
 * Deliberately vague about where the attempt came from: no address, no email, no
 * cookie, no session id (I7). Which limit fired is safe — it is about the caller,
 * not about the account — and the advice is the same either way. The address stays
 * in the audit trail, where it is already recorded and access-controlled.
 */
export function formatStepUpThrottled(input: StepUpThrottledAlert): NotifyMessage {
  const where =
    input.scope === "SESSION"
      ? "this device's session"
      : "one network address trying this account";
  return {
    title: "JobPilot paused repeated password attempts",
    body: `Something using ${where} tried to confirm your password for a security change and failed too many times, so JobPilot is refusing those attempts for ${input.retryAfterMinutes} minutes. Your other devices keep working. If this was not you, change your password and sign out every device in Settings.`,
  };
}
