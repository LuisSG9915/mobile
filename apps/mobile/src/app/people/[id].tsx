import { FlashList } from "@shopify/flash-list";
import { Image } from "expo-image";
import { router, useLocalSearchParams } from "expo-router";
import { Check, ChevronLeft, Eye, EyeOff, Pencil, UserX, X } from "lucide-react-native";
import { useMemo, useState } from "react";
import { Alert, Modal, Pressable, Text, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { toast } from "sonner-native";
import { t } from "../../i18n/es";
import {
  detachFromPerson,
  getPersons,
  mergePersons,
  renamePerson,
  setPersonHidden,
} from "../../people/db";
import { photosOfPerson } from "../../people/queries";
import { usePeople } from "../../people/state";
import { Button, EmptyState, Field } from "../../ui";

const COLUMNS = 3;
const sameName = (a: string, b: string) => a.localeCompare(b, "es", { sensitivity: "base" }) === 0;

export default function PersonScreen() {
  const personId = Number(useLocalSearchParams<{ id: string }>().id);
  const { width } = useWindowDimensions();
  const cell = width / COLUMNS;
  // Cambia con la base de caras: por eso figura en las dependencias.
  const tick = usePeople((s) => s.tick);
  const person = useMemo(() => getPersons().find((p) => p.id === personId), [personId, tick]);
  const photos = useMemo(() => photosOfPerson(personId), [personId, tick]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [draft, setDraft] = useState<string | null>(null);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const saveName = () => {
    const name = draft?.trim() ?? "";
    setDraft(null);
    const twin = name
      ? getPersons().find((p) => p.id !== personId && p.name && sameName(p.name, name))
      : undefined;
    if (!twin) {
      renamePerson(personId, name);
      return;
    }
    Alert.alert(t.people.mergeTitle, t.people.mergeBody(twin.name ?? name), [
      { text: "Cancelar", style: "cancel" },
      { text: t.people.keepApart, onPress: () => renamePerson(personId, name) },
      {
        text: t.people.merge,
        onPress: () => {
          renamePerson(personId, name);
          mergePersons(personId, twin.id);
        },
      },
    ]);
  };

  const detach = () => {
    detachFromPerson(personId, [...selected]);
    toast.success(t.people.detached(selected.size));
    setSelected(new Set());
  };

  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black" edges={["top"]}>
      <View className="flex-row items-center gap-4 px-4 py-3">
        {selected.size > 0 ? (
          <>
            <Pressable
              onPress={() => setSelected(new Set())}
              accessibilityLabel="Cancelar selección"
              hitSlop={12}
            >
              <X size={24} color="#737373" />
            </Pressable>
            <Text className="flex-1 text-xl font-bold text-neutral-900 dark:text-white">
              {t.gallery.selectedN(selected.size)}
            </Text>
            <Pressable
              onPress={detach}
              accessibilityRole="button"
              className="flex-row items-center gap-2 active:opacity-70"
              hitSlop={12}
            >
              <UserX size={20} color="#4f46e5" />
              <Text className="text-sm font-semibold text-accent">{t.people.notThisPerson}</Text>
            </Pressable>
          </>
        ) : (
          <>
            <Pressable onPress={() => router.back()} accessibilityLabel="Volver" hitSlop={12}>
              <ChevronLeft size={24} color="#737373" />
            </Pressable>
            <Pressable
              className="flex-1 flex-row items-center gap-2 active:opacity-70"
              accessibilityRole="button"
              accessibilityHint={t.people.addName}
              disabled={!person}
              onPress={() => setDraft(person?.name ?? "")}
            >
              <Text
                numberOfLines={1}
                className="text-xl font-bold text-neutral-900 dark:text-white shrink"
              >
                {person?.name ?? t.people.addName}
              </Text>
              <Pencil size={16} color="#737373" />
            </Pressable>
            {person ? (
              <Pressable
                onPress={() => {
                  setPersonHidden(personId, !person.hidden);
                  router.back();
                }}
                accessibilityRole="button"
                accessibilityLabel={person.hidden ? t.people.unhide : t.people.hide}
                hitSlop={12}
              >
                {person.hidden ? (
                  <Eye size={22} color="#737373" />
                ) : (
                  <EyeOff size={22} color="#737373" />
                )}
              </Pressable>
            ) : null}
          </>
        )}
      </View>

      {photos.length === 0 ? (
        <EmptyState title={t.people.noPhotos} />
      ) : (
        <FlashList
          data={photos}
          numColumns={COLUMNS}
          keyExtractor={(p) => p.assetId}
          extraData={selected}
          renderItem={({ item }) => {
            const isSelected = selected.has(item.assetId);
            return (
              <Pressable
                accessibilityRole="imagebutton"
                accessibilityLabel="Foto"
                accessibilityState={{ selected: isSelected }}
                onLongPress={() => toggle(item.assetId)}
                onPress={() =>
                  selected.size
                    ? toggle(item.assetId)
                    : router.navigate({
                        pathname: "/media/[id]",
                        params: {
                          id: `l-${item.assetId}`,
                          photoKey: `l-${item.assetId}`,
                          personId: String(personId),
                          assetId: item.assetId,
                          localUri: item.uri,
                          mediaType: "photo",
                          takenAt: String(item.takenAt),
                          width: String(item.width),
                          height: String(item.height),
                        },
                      })
                }
                style={{ width: cell - 1.5, height: cell - 1.5, marginBottom: 1.5 }}
              >
                <Image
                  source={{ uri: item.uri }}
                  recyclingKey={item.assetId}
                  contentFit="cover"
                  style={{ flex: 1 }}
                />
                {isSelected ? (
                  <View className="absolute inset-0 bg-accent/40 items-end p-1">
                    <View className="w-5 h-5 rounded-full bg-accent items-center justify-center">
                      <Check size={12} color="#fff" />
                    </View>
                  </View>
                ) : null}
              </Pressable>
            );
          }}
        />
      )}

      <Modal
        visible={draft !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setDraft(null)}
      >
        <View className="flex-1 bg-black/50 justify-center items-center px-6">
          <View className="bg-white dark:bg-neutral-900 w-full max-w-sm rounded-3xl p-6 gap-4">
            <Field
              label={t.people.nameLabel}
              value={draft ?? ""}
              onChangeText={setDraft}
              autoCapitalize="words"
              autoFocus
              maxLength={60}
              returnKeyType="done"
              onSubmitEditing={saveName}
            />
            <View className="flex-row justify-end gap-2">
              <Button size="sm" variant="ghost" label="Cancelar" onPress={() => setDraft(null)} />
              <Button size="sm" label={t.people.save} onPress={saveName} />
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}
