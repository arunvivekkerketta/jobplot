import ImportForm from "./ImportForm";

export const metadata = { title: "Import profile" };

export const dynamic = "force-dynamic";

export default function ImportPage() {
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <p className="eyebrow">Profile</p>
        <h1 className="page-title mt-1">Import JSON Resume</h1>
        <p className="page-lede">
          Upload or paste a JSON Resume v1 file. It is validated with strict zod
          schemas; every highlight, keyword and entry receives a stable fact id
          used to keep your resumes truthful.
        </p>
      </div>
      <ImportForm />
    </div>
  );
}
