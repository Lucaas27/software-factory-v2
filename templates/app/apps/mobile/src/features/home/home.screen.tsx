import { colors, radius, spacing } from "@app/ui";
import { FlatList, StyleSheet, Text, View } from "react-native";
import { DevLink } from "../../dev/dev-link";
import { useHome } from "./use-home";

export function HomeScreen() {
  const { rows, countLabel } = useHome();
  return (
    <View style={styles.screen}>
      <Text style={styles.count}>{countLabel}</Text>
      <FlatList
        data={rows}
        keyExtractor={(row) => row.id}
        renderItem={({ item }) => (
          <View style={styles.row}>
            <Text style={styles.title}>{item.title}</Text>
            {item.note ? <Text style={styles.note}>{item.note}</Text> : null}
          </View>
        )}
        ListFooterComponent={<DevLink color={colors.text} />}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, padding: spacing.md, backgroundColor: colors.background },
  count: { color: colors.text, marginBottom: spacing.sm },
  row: { backgroundColor: colors.surface, borderRadius: radius.md, padding: spacing.md, marginBottom: spacing.sm },
  title: { color: colors.text, fontSize: 16, fontWeight: "600" },
  note: { color: colors.text, opacity: 0.7, marginTop: spacing.sm / 2 },
});
