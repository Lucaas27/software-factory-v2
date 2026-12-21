import { devStates } from "@app/shared/dev";
import { useRouter } from "expo-router";
import * as Updates from "expo-updates";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { getLatestUpdate, runningLines } from "./running-update";

const formatDate = (date: Date) =>
  date.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

// Which update the phone is running, and a button that gets the newest one and restarts on it.
function Running() {
  const [status, setStatus] = useState<string | null>(null);
  const lines = runningLines(
    {
      enabled: Updates.isEnabled,
      isEmbeddedLaunch: Updates.isEmbeddedLaunch,
      updateId: Updates.updateId,
      createdAt: Updates.createdAt,
      channel: Updates.channel,
      runtimeVersion: Updates.runtimeVersion,
    },
    formatDate,
  );
  return (
    <View style={{ paddingVertical: 8 }}>
      {lines.map((line) => (
        <Text key={line} style={{ paddingVertical: 2 }}>
          {line}
        </Text>
      ))}
      {Updates.isEnabled ? (
        <Pressable
          accessibilityRole="button"
          onPress={async () => {
            setStatus("Checking…");
            setStatus(await getLatestUpdate(Updates));
          }}
        >
          <Text style={{ paddingVertical: 12, fontWeight: "600" }}>Get latest update</Text>
        </Pressable>
      ) : null}
      {status ? <Text>{status}</Text> : null}
    </View>
  );
}

// Which update is running, then jump-to-state: opens Home with fake data for each state.
export function DevScreen() {
  const router = useRouter();
  return (
    <View style={{ flex: 1, padding: 16 }}>
      <Text style={{ fontSize: 20, fontWeight: "700" }}>Developer</Text>
      <Running />
      {devStates.map((state) => (
        <Pressable key={state} onPress={() => router.push({ pathname: "/", params: { state } })}>
          <Text style={{ paddingVertical: 12 }}>Home: {state}</Text>
        </Pressable>
      ))}
    </View>
  );
}
