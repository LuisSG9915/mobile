import { FlashList } from "@shopify/flash-list";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Image } from "expo-image";
import { router } from "expo-router";
import { Check, ChevronLeft, LockKeyhole, Play } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
import { Alert, AppState, Pressable, Text, useWindowDimensions, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { toast } from "sonner-native";
import { api } from "../api/client";
import { t } from "../i18n/es";
import { type UnlockResult, unlockPrivateFolder } from "../lib/private-lock";
import { setPrivate } from "../lib/private-media";
import { invalidateMediaLifecycleQueries } from "../lib/query-client";
import { thumbhashPlaceholder } from "../lib/thumbhash-placeholder";
import { toUserMessage } from "../lib/user-message";
import { Button, EmptyState, ErrorState } from "../ui";

const COLUMNS = 3;

export default function PrivateScreen() {
  const [state, setState] = useState<"locked" | UnlockResult>("locked");

  const unlock = useCallback(() => {
    void unlockPrivateFolder()
      .then(setState)
      .catch(() => setState("cancelled"));
  }, []);

  useEffect(() => {
    unlock();
    // Se vuelve a cerrar al salir de la app; así tampoco queda visible en la lista de recientes.
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "background") setState((prev) => (prev === "unlocked" ? "locked" : prev));
    });
    return () => sub.remove();
  }, [unlock]);

  if (state === "unlocked") return <PrivateGrid />;
  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black">
      <Header />
      <View className="flex-1 items-center justify-center px-8 gap-4">
        <LockKeyhole size={40} color="#737373" />
        <Text className="text-base text-center text-neutral-600 dark:text-neutral-300">
          {state === "no_device_lock" ? t.private.noDeviceLock : t.private.lockedBody}
        </Text>
        <Button label={t.private.unlock} onPress={unlock} />
      </View>
    </SafeAreaView>
  );
}

function Header({ count, onRelease }: { count?: number; onRelease?: () => void }) {
  return (
    <View className="flex-row items-center gap-3 px-4 py-3">
      <Pressable onPress={() => router.back()} accessibilityLabel="Volver" hitSlop={12}>
        <ChevronLeft size={24} color="#737373" />
      </Pressable>
      <Text className="flex-1 text-xl font-bold text-neutral-900 dark:text-white">
        {count ? t.gallery.selectedN(count) : t.private.title}
      </Text>
      {count && onRelease ? (
        <Button size="sm" variant="ghost" label={t.private.release} onPress={onRelease} />
      ) : null}
    </View>
  );
}

function PrivateGrid() {
  const { width } = useWindowDimensions();
  const cell = width / COLUMNS;
  const qc = useQueryClient();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const query = useInfiniteQuery({
    queryKey: ["private"],
    queryFn: ({ pageParam }) => api.privateMedia({ cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // Nada de esto debe sobrevivir al cierre de la carpeta.
    gcTime: 0,
  });
  const release = useMutation({
    mutationFn: (ids: string[]) => setPrivate(ids, false),
    onSuccess: () => {
      setSelected(new Set());
      toast.success(t.private.released);
      void qc.invalidateQueries({ queryKey: ["private"] });
      void invalidateMediaLifecycleQueries(qc);
    },
    onError: (err: Error) => toast.error(toUserMessage(err)),
  });
  const items = query.data?.pages.flatMap((p) => p.items) ?? [];

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const confirmRelease = () =>
    Alert.alert(t.private.release, t.private.releaseConfirm(selected.size), [
      { text: "Cancelar", style: "cancel" },
      { text: t.private.release, onPress: () => release.mutate([...selected]) },
    ]);

  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black" edges={["top"]}>
      <Header count={selected.size} onRelease={confirmRelease} />
      {query.isError ? (
        <ErrorState onRetry={() => void query.refetch()} />
      ) : items.length === 0 && !query.isLoading ? (
        <EmptyState title={t.private.empty} body={t.private.emptyBody} />
      ) : (
        <FlashList
          data={items}
          numColumns={COLUMNS}
          keyExtractor={(i) => i.id}
          extraData={selected}
          onEndReached={() => {
            if (query.hasNextPage && !query.isFetchingNextPage) void query.fetchNextPage();
          }}
          renderItem={({ item }) => {
            const isSelected = selected.has(item.id);
            return (
              <Pressable
                accessibilityRole="imagebutton"
                accessibilityLabel={item.mediaType === "video" ? "Video" : "Foto"}
                accessibilityState={{ selected: isSelected }}
                onLongPress={() => toggle(item.id)}
                onPress={() =>
                  selected.size
                    ? toggle(item.id)
                    : router.navigate({
                        pathname: "/media/[id]",
                        params: { id: item.id, private: "1", mediaType: item.mediaType },
                      })
                }
                style={{ width: cell - 1.5, height: cell - 1.5, marginBottom: 1.5 }}
              >
                <Image
                  source={{ uri: item.thumbUrl }}
                  placeholder={thumbhashPlaceholder(item.thumbhash)}
                  contentFit="cover"
                  // Sin caché en disco: las miniaturas privadas no deben quedar en el teléfono.
                  cachePolicy="memory"
                  style={{ flex: 1 }}
                />
                {item.mediaType === "video" ? (
                  <View className="absolute bottom-1 right-1 bg-black/60 rounded-md p-1">
                    <Play size={10} color="#fff" />
                  </View>
                ) : null}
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
    </SafeAreaView>
  );
}
