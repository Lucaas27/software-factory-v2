import { SettingsPage } from "../../../components/pages/settings-page";

export const metadata = { title: "Settings · Software Factory" };
// Read when the page is served, not when it is built.
export const dynamic = "force-dynamic";

export default function Page() {
  return <SettingsPage builtInWorker={process.env.FACTORY_BUILTIN_WORKER === "1"} />;
}
