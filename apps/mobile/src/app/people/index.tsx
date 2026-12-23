import { FlashList } from "@shopify/flash-list";
import { router, useFocusEffect } from "expo-router";
import { ChevronLeft, Eye, EyeOff, ScanFace, Trash2 } from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import { Alert, Platform, Pressable, Text, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { toast } from "sonner-native";
import { t } from "../../i18n/es";
import {
  disablePeople,
  enablePeople,
  indexPeople,
  isPeopleEnabled,
  peopleSupported,
} from "../../people/indexer";
import { listPeople } from "../../people/queries";
import { usePeople } from "../../people/state";
import { Button, EmptyState } from "../../ui";
import { FaceAvatar } from "../../ui/FaceAvatar";

const COLUMNS = 3;

export default function PeopleScreen() {
  const { width } = useWindowDimensions();
  // Cambia con la base de caras: por eso figura en las dependencias.
  const tick = usePeople((s) => s.tick);
  const [showHidden, setShowHidden] = useState(false);
  const enabled = useMemo(isPeopleEnabled, [tick]);
  const people = useMemo(() => (enabled ? listPeople() : []), [enabled, tick]);
  const shown = people.filter((p) => p.hidden === showHidden);
  const anyHidden = people.some((p) => p.hidden);

  useFocusEffect(
    useCallback(() => {
      if (enabled) void indexPeople();
    }, [enabled]),
  );

  const confirmDisable = () =>
    Alert.alert(t.people.disable, t.people.disableBody, [
      { text: "Cancelar", style: "cancel" },
      {
        text: t.people.disable,
        style: "destructive",
        onPress: () => {
          disablePeople();
          setShowHidden(false);
          toast.success(t.people.disabled);
        },
      },
    ]);

  const avatar = Math.min(112, width / COLUMNS - 24);

  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black" edges={["top"]}>
      <View className="flex-row items-center gap-4 px-4 py-3">
        <Pressable onPress={() => router.back()} accessibilityLabel="Volver" hitSlop={12}>
          <ChevronLeft size={24} color="#737373" />
        </Pressable>
        <Text className="flex-1 text-xl font-bold text-neutral-900 dark:text-white">
          {t.people.title}
        </Text>
        {anyHidden || showHidden ? (
          <Pressable
            onPress={() => setShowHidden((v) => !v)}
            accessibilityRole="button"
            accessibilityLabel={showHidden ? t.people.showVisible : t.people.showHidden}
            hitSlop={12}
          >
            {showHidden ? <Eye size={22} color="#737373" /> : <EyeOff size={22} color="#737373" />}
          </Pressable>
        ) : null}
        {enabled ? (
          <Pressable
            onPress={confirmDisable}
            accessibilityRole="button"
            accessibilityLabel={t.people.disable}
            hitSlop={12}
          >
            <Trash2 size={21} color="#737373" />
          </Pressable>
        ) : null}
      </View>

      {!peopleSupported() ? (
        <EmptyState
          title={Platform.OS === "android" ? t.people.needsUpdate : t.people.androidOnly}
        />
      ) : !enabled ? (
        <View className="flex-1 items-center justify-center px-8 gap-4">
          <ScanFace size={48} color="#4f46e5" />
          <Text className="text-xl font-bold text-center text-neutral-900 dark:text-white">
            {t.people.introTitle}
          </Text>
          <Text className="text-base text-center text-neutral-600 dark:text-neutral-300">
            {t.people.introBody}
          </Text>
          <Button label={t.people.enable} onPress={enablePeople} />
        </View>
      ) : (
        <>
          <StatusBar />
          {shown.length === 0 ? (
            <EmptyState title={t.people.empty} body={t.people.emptyBody} />
          ) : (
            <FlashList
              data={shown}
              numColumns={COLUMNS}
              keyExtractor={(p) => String(p.id)}
              contentContainerStyle={{ paddingBottom: 32 }}
              renderItem={({ item }) => (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${item.name ?? t.people.unnamed}, ${t.people.photos(item.photoCount)}`}
                  onPress={() =>
                    router.push({ pathname: "/people/[id]", params: { id: String(item.id) } })
                  }
                  className="items-center gap-1.5 py-3 active:opacity-70"
                >
                  <FaceAvatar faceId={item.coverFaceId} size={avatar} />
                  <Text
                    numberOfLines={1}
                    className={`text-sm font-semibold px-2 ${item.name ? "text-neutral-900 dark:text-white" : "text-neutral-500"}`}
                  >
                    {item.name ?? t.people.unnamed}
                  </Text>
                  <Text className="text-xs text-neutral-500">
                    {t.people.photos(item.photoCount)}
                  </Text>
                </Pressable>
              )}
            />
          )}
        </>
      )}
    </SafeAreaView>
  );
}

/** Aparte para que el avance foto a foto no vuelva a pintar la cuadrícula. */
function StatusBar() {
  const { status, done, total } = usePeople();
  if (status === "running" && total > 0) {
    return (
      <View
        className="px-4 pb-3 gap-1.5"
        accessibilityRole="progressbar"
        accessibilityValue={{ min: 0, max: total, now: done }}
      >
        <Text className="text-sm text-neutral-600 dark:text-neutral-300">
          {t.people.analyzing(done, total)}
        </Text>
        <View className="h-1.5 rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden">
          <View className="h-full bg-accent" style={{ width: `${(done / total) * 100}%` }} />
        </View>
        <Text className="text-xs text-neutral-500">{t.people.analyzingHint}</Text>
      </View>
    );
  }
  const problem =
    status === "offline"
      ? t.people.offline
      : status === "no_access"
        ? t.people.noAccess
        : status === "failed"
          ? t.people.failed
          : null;
  if (!problem) return null;
  return (
    <View className="flex-row items-center gap-3 px-4 pb-3">
      <Text className="flex-1 text-sm text-amber-700 dark:text-amber-400">{problem}</Text>
      <Button size="sm" variant="ghost" label={t.backup.retry} onPress={() => void indexPeople()} />
    </View>
  );
}
