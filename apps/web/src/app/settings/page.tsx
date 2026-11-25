import { prisma } from "@jobpilot/db";
import { requireUser } from "@/lib/session";
import SettingsForm from "./SettingsForm";
import ChangePasswordForm from "./ChangePasswordForm";
import SessionsPanel from "./SessionsPanel";

export const metadata = { title: "Settings" };

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const { userId } = await requireUser();
  const settings = await prisma.settings.upsert({
    where: { userId },
    update: {},
    create: { userId },
  });

  return (
    <div className="space-y-6">
      <div>
        <p className="eyebrow">Account</p>
        <h1 className="page-title mt-1">Settings</h1>
        <p className="page-lede">
          Defaults from the seed: mode COPILOT, daily cap 10, match threshold 75,
          kill switch off, submissions off.
        </p>
      </div>
      <SettingsForm
        initial={{
          mode: settings.mode,
          dailyCap: settings.dailyCap,
          matchThreshold: settings.matchThreshold,
          killSwitch: settings.killSwitch,
          allowSubmit: settings.allowSubmit,
        }}
      />
      <ChangePasswordForm />
      <SessionsPanel />
    </div>
  );
}
