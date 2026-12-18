import { devStates } from "@app/shared/dev";
import { useRouter } from "expo-router";
import { Pressable, Text, View } from "react-native";

// Jump-to-state: opens Home with fake data for each state.
export function DevScreen() {
  const router = useRouter();
  return (
    <View style={{ flex: 1, padding: 16 }}>
      <Text style={{ fontSize: 20, fontWeight: "700" }}>Developer</Text>
      {devStates.map((state) => (
        <Pressable key={state} onPress={() => router.push({ pathname: "/", params: { state } })}>
          <Text style={{ paddingVertical: 12 }}>Home: {state}</Text>
        </Pressable>
      ))}
    </View>
  );
}
