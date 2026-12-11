import { headers } from "next/headers";
import { Dashboard } from "../components/dashboard/dashboard";
import { readServerAuthConfig } from "../server/auth/config";
import { getAuthHttp } from "../server/auth/singleton";

export default async function HomePage() {
  const incoming = await headers();
  // The whole header set goes along so local mode can tell a request from this machine from one via a proxy.
  const authRequest = new Request("https://factory.invalid/", { headers: new Headers(incoming) });
  const identity = getAuthHttp().authenticate(authRequest);

  if (identity) {
    return <Dashboard />;
  }

  const { auth } = readServerAuthConfig(process.env);

  return (
    <main className="login-page">
      <section className="login-card" aria-labelledby="login-title">
        <p className="login-eyebrow">SOFTWARE FACTORY</p>
        <h1 id="login-title">Sign in</h1>
        <p>Use an authorized account to access your factory.</p>
        <div className="login-actions">
          {auth.github && (
            <form action="/auth/login/github" method="post">
              <button type="submit">Continue with GitHub</button>
            </form>
          )}
          {auth.oidc && (
            <form action="/auth/login/oidc" method="post">
              <button type="submit">Continue with your identity provider</button>
            </form>
          )}
        </div>
      </section>
    </main>
  );
}
