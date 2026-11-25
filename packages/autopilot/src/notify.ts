import {
  formatHumanNeeded,
  formatStepUpThrottled,
  type NotifyInput,
  type NotifyMessage,
  type StepUpThrottledAlert,
} from "@jobpilot/core";

export interface NotifyDeps {
  /** Injected so tests never touch the network. */
  fetchImpl?: typeof fetch;
  /** Overrides NOTIFY_WEBHOOK_URL; an empty string means "not configured". */
  url?: string | null;
  audit: (payload: Record<string, unknown>) => Promise<void>;
  timeoutMs?: number;
}

/**
 * Posts one message to the owner's webhook and records what happened.
 *
 * The webhook is optional: without one, the audit row is the whole record. Only
 * https endpoints are accepted, so a misconfigured http URL cannot leak the
 * message to the network in clear text. The audit row carries codes, not the
 * message text, because the message is stored nowhere and needs no copy.
 *
 * Shared by every notification so the two callers cannot drift into different
 * delivery rules (gate 45).
 */
async function deliver(
  message: NotifyMessage,
  code: string,
  deps: NotifyDeps,
): Promise<void> {
  const url = deps.url ?? process.env.NOTIFY_WEBHOOK_URL ?? "";

  if (!url) {
    await deps.audit({ delivered: false, reason: "NOT_CONFIGURED", code });
    return;
  }
  if (!url.startsWith("https://")) {
    await deps.audit({ delivered: false, reason: "INSECURE_URL", code });
    return;
  }

  try {
    const response = await (deps.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `${message.title}\n${message.body}` }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 5_000),
    });
    await deps.audit({ delivered: response.ok, status: response.status, code });
  } catch {
    await deps.audit({ delivered: false, reason: "REQUEST_FAILED", code });
  }
}

/** Tells the user an application stopped and needs them (M6). */
export async function notifyHumanNeeded(
  input: NotifyInput,
  deps: NotifyDeps,
): Promise<void> {
  await deliver(formatHumanNeeded(input), input.reason, deps);
}

/**
 * Tells the owner that step-up re-authentication was throttled (gate 45).
 *
 * This is the case where silence is the damage: a stolen cookie can no longer
 * spend the account's failure budget, so the attacker's attempts are simply
 * refused — three from that session, a larger allowance per address — and the
 * owner would otherwise never learn that somebody was holding their session and
 * guessing. The attempt is already in the audit trail; this makes it an event the
 * owner hears about.
 */
export async function notifyStepUpThrottled(
  input: StepUpThrottledAlert,
  deps: NotifyDeps,
): Promise<void> {
  await deliver(formatStepUpThrottled(input), `STEP_UP_THROTTLED_${input.scope}`, deps);
}
