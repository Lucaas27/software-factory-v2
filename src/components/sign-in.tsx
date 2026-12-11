import type { AuthConfig } from "../auth/config";

export function SignIn({ auth }: { auth: AuthConfig }) {
  return (
    <main className="grid min-h-svh place-items-center bg-background p-6 text-foreground">
      <section
        className="w-full max-w-sm rounded-lg border border-border bg-card p-8"
        aria-labelledby="login-title"
      >
        <p className="m-0 font-mono text-xs tracking-widest text-muted-foreground">SOFTWARE FACTORY</p>
        <h1 id="login-title" className="m-0 mt-2 font-mono text-2xl font-semibold">Sign in</h1>
        <p className="m-0 mt-2 text-sm text-muted-foreground">Use an authorized account to access your factory.</p>
        <div className="mt-6 flex flex-col gap-2">
          {auth.github && (
            <form action="/auth/login/github" method="post">
              <button
                type="submit"
                className="h-10 w-full cursor-pointer rounded-md border-0 bg-primary text-sm font-medium text-primary-foreground hover:opacity-90"
              >
                Continue with GitHub
              </button>
            </form>
          )}
          {auth.oidc && (
            <form action="/auth/login/oidc" method="post">
              <button
                type="submit"
                className="h-10 w-full cursor-pointer rounded-md border border-border bg-transparent text-sm font-medium text-foreground hover:bg-muted"
              >
                Continue with your identity provider
              </button>
            </form>
          )}
          {auth.local && (
            <p className="m-0 text-sm text-muted-foreground">
              Local mode only works from this machine. Open the factory at http://localhost, not through a proxy or
              tunnel.
            </p>
          )}
        </div>
      </section>
    </main>
  );
}
