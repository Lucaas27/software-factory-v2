import { headers } from "next/headers";
import type { ReactNode } from "react";
import { AppShell } from "../../components/shell/app-shell";
import { SignIn } from "../../components/sign-in";
import { readServerAuthConfig } from "../../server/auth/config";
import { pageIdentity } from "../../server/auth/page-identity";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const identity = await pageIdentity();
  const { auth } = readServerAuthConfig(process.env);

  if (!identity) {
    return <SignIn auth={auth} />;
  }

  const nonce = (await headers()).get("x-nonce") ?? undefined;

  return (
    <AppShell local={identity.provider === "local"} nonce={nonce}>
      {children}
    </AppShell>
  );
}
