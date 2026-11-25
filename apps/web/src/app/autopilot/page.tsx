import { loadAutopilotStatus } from "@jobpilot/autopilot";
import { requireUser } from "@/lib/session";
import AutopilotPanel from "./AutopilotPanel";

export const metadata = { title: "Auto-Pilot" };

export const dynamic = "force-dynamic";

export default async function AutopilotPage() {
  const { userId } = await requireUser();
  const status = await loadAutopilotStatus(userId);

  return (
    <div className="space-y-6" data-testid="autopilot-page">
      <div className="page-header">
        <div>
          <p className="eyebrow">Ship</p>
          <h1 className="page-title mt-1">Auto-Pilot</h1>
          <p className="page-lede">
            Auto-Pilot submits only to portals you unlock, only above the match
            threshold, only with an approved resume, and only while the kill switch
            is off and the daily cap has room. Every action is audited.
          </p>
        </div>
      </div>
      <AutopilotPanel initial={status} />
    </div>
  );
}