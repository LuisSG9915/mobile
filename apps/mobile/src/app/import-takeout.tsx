import { router } from "expo-router";
import { ArrowLeft, FolderInput } from "lucide-react-native";
import { Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { t } from "../i18n/es";
import { Card } from "../ui";

/** El importador masivo de carpetas/ZIP de Google Takeout corre en web/escritorio. */
export default function ImportTakeoutNativeScreen() {
  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black">
      <View className="px-5 py-4 gap-4">
        <View className="flex-row items-center gap-3">
          <Pressable
            onPress={() => router.back()}
            accessibilityRole="button"
            className="p-2 -ml-2 rounded-full"
          >
            <ArrowLeft size={22} color="#6366f1" />
          </Pressable>
          <Text className="text-2xl font-bold text-neutral-900 dark:text-white">
            {t.takeout.title}
          </Text>
        </View>
        <Card className="gap-3">
          <View className="flex-row items-center gap-2.5">
            <FolderInput size={20} color="#6366f1" />
            <Text className="text-base font-semibold text-neutral-900 dark:text-white">
              Disponible en navegador de escritorio
            </Text>
          </View>
          <Text className="text-sm text-neutral-500 leading-relaxed">{t.takeout.nativeHint}</Text>
        </Card>
      </View>
    </SafeAreaView>
  );
}
