import { ResetForm } from "./ResetForm";

export const metadata = { title: "Reset password" };

export default async function ResetPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  const params = await searchParams;
  const token = Array.isArray(params.token) ? params.token[0] : params.token;

  return (
    <div className="flex min-h-[60vh] items-center justify-center">
      {token ? (
        <ResetForm token={token} />
      ) : (
        <div className="card w-full max-w-sm space-y-3 p-6">
          <p className="eyebrow">Password</p>
          <h1 className="text-2xl font-semibold tracking-tight">Reset password</h1>
          <p className="text-sm leading-relaxed text-ink-soft">
            This page needs a reset link. Ask the operator to issue one; links are
            single use and expire after an hour.
          </p>
        </div>
      )}
    </div>
  );
}
