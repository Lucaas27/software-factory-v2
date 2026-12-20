import { colors, radius, spacing } from "@app/ui";
import { downloadButtons } from "./landing.logic";
import { useStoreLink } from "./use-store-link";

// The front page: the app's name and where to get it. Pricing, screenshots and more can be added here later.
export function LandingScreen({
  name,
  bundleId,
  links,
  country = "gb",
  fetcher,
}: {
  name: string;
  bundleId: string;
  links: { appStore: string | null };
  // The App Store country asked about, as Apple spells it: "gb" is the UK.
  country?: string;
  fetcher?: typeof fetch;
}) {
  const appStore = useStoreLink(bundleId, links.appStore, country, fetcher);

  return (
    <main
      style={{
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: spacing.md,
        padding: spacing.md,
        background: colors.background,
        color: colors.text,
        textAlign: "center",
      }}
    >
      <h1 style={{ margin: 0, fontSize: 32 }}>{name}</h1>
      <p style={{ margin: 0, opacity: 0.7 }}>Get the app on your phone.</p>
      {downloadButtons({ appStore }).map((button) => {
        const style = {
          display: "inline-block",
          padding: `${spacing.sm}px ${spacing.md}px`,
          borderRadius: radius.md,
          background: colors.surface,
          color: colors.text,
          textDecoration: "none",
          fontWeight: 600,
        };

        return button.href ? (
          <a key={button.store} href={button.href} style={style}>
            {button.text}
          </a>
        ) : (
          <span key={button.store} style={{ ...style, opacity: 0.6 }}>
            {button.text}
          </span>
        );
      })}
    </main>
  );
}
