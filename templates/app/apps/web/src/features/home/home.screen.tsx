import type { SampleItem } from "@app/shared";
import { colors, radius, spacing } from "@app/ui";
import { useHome } from "./use-home";

export function HomeScreen({ items }: { items?: SampleItem[] }) {
  const { rows, countLabel } = useHome(items);
  return (
    <main style={{ padding: spacing.md, background: colors.background, color: colors.text, minHeight: "100vh" }}>
      <p style={{ marginBottom: spacing.sm }}>{countLabel}</p>
      <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {rows.map((row) => (
          <li
            key={row.id}
            style={{
              background: colors.surface,
              borderRadius: radius.md,
              padding: spacing.md,
              marginBottom: spacing.sm,
            }}
          >
            <div style={{ fontSize: 16, fontWeight: 600 }}>{row.title}</div>
            {row.note ? <div style={{ opacity: 0.7, marginTop: spacing.sm / 2 }}>{row.note}</div> : null}
          </li>
        ))}
      </ul>
    </main>
  );
}
