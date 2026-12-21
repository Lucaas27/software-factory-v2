import { useRouter } from "expo-router";
import { Pressable, Text } from "react-native";
import { devEnabled } from "./dev-enabled";

// The way into the developer screen on a staging phone. Put it on a screen people reach easily (Profile or Settings,
// else Home). It renders nothing in production, where the developer screen is not in the bundle.
export function DevLink({ enabled = devEnabled(), color }: { enabled?: boolean; color?: string }) {
  const router = useRouter();
  if (!enabled) return null;
  return (
    <Pressable accessibilityRole="button" onPress={() => router.push("/dev")}>
      <Text style={{ paddingVertical: 12, color, opacity: 0.7 }}>Developer</Text>
    </Pressable>
  );
}
