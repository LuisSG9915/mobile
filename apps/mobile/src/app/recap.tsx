import type { TripGroup } from "@photos/shared";
import { useQuery } from "@tanstack/react-query";
import { Image } from "expo-image";
import { router, useLocalSearchParams } from "expo-router";
import {
  Calendar,
  Camera,
  ChevronLeft,
  Compass,
  Globe,
  Heart,
  Image as ImageIcon,
  MapPin,
  Play,
  Sparkles,
  Video,
} from "lucide-react-native";
import { useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { api } from "../api/client";
import { t } from "../i18n/es";
import { formatBytes, formatDuration } from "../lib/format";
import { thumbhashPlaceholder } from "../lib/thumbhash-placeholder";
import { EmptyState } from "../ui";

const SHORT_MONTHS = ["E", "F", "M", "A", "M", "J", "J", "A", "S", "O", "N", "D"];

function StatCard({
  icon,
  label,
  value,
  width,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  width: number;
}) {
  return (
    <View
      style={{ width }}
      className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-3.5 gap-1.5"
    >
      {icon}
      <Text className="text-xl font-bold text-neutral-900 dark:text-white">{value}</Text>
      <Text className="text-xs text-neutral-500 dark:text-neutral-400" numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

function TripCard({ trip }: { trip: TripGroup }) {
  return (
    <Pressable
      onPress={() =>
        router.push({
          pathname: "/search",
          params: {
            dateFrom: trip.startDate,
            dateTo: trip.endDate,
            label: trip.title,
          },
        })
      }
      className="w-64 rounded-2xl overflow-hidden border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 active:opacity-85"
    >
      <View className="h-36 bg-neutral-200 dark:bg-neutral-800">
        {trip.coverThumbUrl ? (
          <Image
            source={{ uri: trip.coverThumbUrl }}
            placeholder={thumbhashPlaceholder(trip.coverThumbhash)}
            contentFit="cover"
            style={{ width: "100%", height: "100%" }}
          />
        ) : null}
        <View className="absolute bottom-2 left-2 px-2 py-0.5 rounded-full bg-black/65">
          <Text className="text-[11px] font-medium text-white">
            {t.memories.tripDays(trip.durationDays)}
          </Text>
        </View>
      </View>
      <View className="p-3 gap-1">
        <Text className="text-sm font-bold text-neutral-900 dark:text-white" numberOfLines={1}>
          {trip.title}
        </Text>
        <Text className="text-xs text-neutral-500 dark:text-neutral-400" numberOfLines={1}>
          {trip.startDate} → {trip.endDate} · {t.memories.tripItems(trip.totalCount)}
        </Text>
      </View>
    </Pressable>
  );
}

export default function RecapScreen() {
  const params = useLocalSearchParams<{ year?: string }>();
  const initialYear = params.year ? Number.parseInt(params.year, 10) : undefined;
  const [selectedYear, setSelectedYear] = useState<number | undefined>(
    Number.isFinite(initialYear) ? initialYear : undefined,
  );
  const { width } = useWindowDimensions();

  const recapQuery = useQuery({
    queryKey: ["recap", selectedYear ?? "latest"],
    queryFn: () => api.recap(selectedYear),
  });

  const data = recapQuery.data;
  const statCardWidth = Math.max(130, (Math.min(width, 900) - 44) / 2);
  const highlightCols = width > 768 ? 4 : 3;
  const highlightGap = 6;
  const highlightSize =
    (Math.min(width, 900) - 32 - highlightGap * (highlightCols - 1)) / highlightCols;

  const maxMonthCount = Math.max(1, ...(data?.monthlyCounts.map((m) => m.count) ?? [1]));

  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black" edges={["top", "bottom"]}>
      {/* Cabecera */}
      <View className="flex-row items-center justify-between px-3 py-2.5 border-b border-neutral-200/60 dark:border-neutral-900">
        <View className="flex-row items-center gap-2">
          <Pressable
            onPress={() => router.back()}
            hitSlop={12}
            accessibilityLabel="Volver"
            className="p-1 rounded-full active:bg-neutral-200 dark:active:bg-neutral-800"
          >
            <ChevronLeft size={26} color="#737373" />
          </Pressable>
          <View>
            <Text className="text-lg font-bold text-neutral-900 dark:text-white">
              {data ? t.memories.recapTitle(data.year) : t.search.openRecap}
            </Text>
            <Text className="text-xs text-neutral-500">{t.memories.recapSubtitle}</Text>
          </View>
        </View>
        <Sparkles size={20} color="#6366f1" />
      </View>

      {recapQuery.isLoading ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator size="large" color="#4f46e5" />
        </View>
      ) : !data || data.totalCount === 0 ? (
        <View className="flex-1 justify-center px-6">
          <EmptyState title={t.search.openRecap} body={t.memories.recapEmpty} />
        </View>
      ) : (
        <ScrollView
          className="flex-1"
          contentContainerStyle={{
            padding: 16,
            gap: 24,
            maxWidth: 900,
            width: "100%",
            alignSelf: "center",
          }}
          showsVerticalScrollIndicator={false}
        >
          {/* Selector de año */}
          {data.availableYears.length > 1 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ gap: 8 }}
            >
              {data.availableYears.map((yr) => {
                const active = yr === data.year;
                return (
                  <Pressable
                    key={yr}
                    onPress={() => setSelectedYear(yr)}
                    className={`px-4 py-1.5 rounded-full border ${
                      active
                        ? "bg-indigo-600 border-indigo-600"
                        : "bg-white dark:bg-neutral-900 border-neutral-200 dark:border-neutral-800"
                    }`}
                  >
                    <Text
                      className={`text-sm font-semibold ${
                        active ? "text-white" : "text-neutral-700 dark:text-neutral-300"
                      }`}
                    >
                      {yr}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          {/* Estadísticas clave */}
          <View className="flex-row flex-wrap gap-3">
            <StatCard
              icon={<ImageIcon size={18} color="#4f46e5" />}
              label={t.memories.recapPhotos}
              value={String(data.totalPhotos)}
              width={statCardWidth}
            />
            <StatCard
              icon={<Video size={18} color="#ec4899" />}
              label={t.memories.recapVideos}
              value={String(data.totalVideos)}
              width={statCardWidth}
            />
            <StatCard
              icon={<Calendar size={18} color="#10b981" />}
              label={t.memories.recapDays}
              value={String(data.activeDays)}
              width={statCardWidth}
            />
            <StatCard
              icon={<Compass size={18} color="#f59e0b" />}
              label={t.memories.recapTrips}
              value={String(data.tripsCount)}
              width={statCardWidth}
            />
            <StatCard
              icon={<Heart size={18} color="#f43f5e" />}
              label={t.memories.recapFavorites}
              value={String(data.favoritesCount)}
              width={statCardWidth}
            />
            <StatCard
              icon={<Globe size={18} color="#0ea5e9" />}
              label={`${t.memories.recapCountries} · ${formatBytes(data.totalBytes)}`}
              value={String(data.countriesCount)}
              width={statCardWidth}
            />
          </View>

          {/* Actividad mensual */}
          <View className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4 gap-3">
            <Text className="text-sm font-bold text-neutral-900 dark:text-white">
              {t.memories.recapMonthlyTitle}
            </Text>
            <View className="flex-row items-end justify-between h-24 pt-2 gap-1">
              {data.monthlyCounts.map((m, idx) => {
                const ratio = m.count / maxMonthCount;
                const barH = Math.max(4, Math.round(ratio * 72));
                const isPeak = data.busiestMonth?.month === m.month;
                return (
                  <View key={m.month} className="flex-1 items-center gap-1">
                    <View
                      style={{ height: barH }}
                      className={`w-full max-w-[18px] rounded-t-md ${
                        isPeak
                          ? "bg-indigo-600"
                          : m.count > 0
                            ? "bg-indigo-300 dark:bg-indigo-800"
                            : "bg-neutral-200 dark:bg-neutral-800"
                      }`}
                    />
                    <Text className="text-[10px] text-neutral-500">{SHORT_MONTHS[idx] ?? ""}</Text>
                  </View>
                );
              })}
            </View>
          </View>

          {/* Viajes del año */}
          <View className="gap-3">
            <Text className="text-base font-bold text-neutral-900 dark:text-white">
              {t.memories.recapTripsTitle}
            </Text>
            {data.trips.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ gap: 12 }}
              >
                {data.trips.map((trip) => (
                  <TripCard key={trip.id} trip={trip} />
                ))}
              </ScrollView>
            ) : (
              <Text className="text-xs text-neutral-500">{t.memories.tripsEmpty}</Text>
            )}
          </View>

          {/* Lugares y Cámaras */}
          {data.topCities.length > 0 ? (
            <View className="gap-2.5">
              <Text className="text-base font-bold text-neutral-900 dark:text-white">
                {t.memories.recapTopPlaces}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                {data.topCities.map((c) => (
                  <Pressable
                    key={`${c.city}-${c.country ?? ""}`}
                    onPress={() =>
                      router.push({
                        pathname: "/search",
                        params: { q: `${c.city} ${data.year}` },
                      })
                    }
                    className="flex-row items-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 active:opacity-80"
                  >
                    <MapPin size={14} color="#4f46e5" />
                    <Text className="text-xs font-semibold text-neutral-900 dark:text-white">
                      {c.city}
                    </Text>
                    <Text className="text-xs text-neutral-500">({c.count})</Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}

          {data.topCameras.length > 0 ? (
            <View className="gap-2.5">
              <Text className="text-base font-bold text-neutral-900 dark:text-white">
                {t.memories.recapTopCameras}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                {data.topCameras.map((cam) => (
                  <Pressable
                    key={cam.name}
                    onPress={() =>
                      router.push({
                        pathname: "/search",
                        params: { q: `camara:${cam.name.split(" ")[0]} ${data.year}` },
                      })
                    }
                    className="flex-row items-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 active:opacity-80"
                  >
                    <Camera size={14} color="#6366f1" />
                    <Text className="text-xs font-semibold text-neutral-900 dark:text-white">
                      {cam.name}
                    </Text>
                    <Text className="text-xs text-neutral-500">({cam.count})</Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}

          {/* Momentos destacados */}
          {data.highlights.length > 0 ? (
            <View className="gap-3">
              <Text className="text-base font-bold text-neutral-900 dark:text-white">
                {t.memories.recapHighlights}
              </Text>
              <View className="flex-row flex-wrap" style={{ gap: highlightGap }}>
                {data.highlights.map((item) => (
                  <Pressable
                    key={item.id}
                    onPress={() => router.navigate(`/media/${item.id}`)}
                    style={{ width: highlightSize, height: highlightSize }}
                    className="rounded-xl overflow-hidden bg-neutral-200 dark:bg-neutral-800 active:opacity-80"
                  >
                    <Image
                      source={{ uri: item.thumbUrl }}
                      placeholder={thumbhashPlaceholder(item.thumbhash)}
                      contentFit="cover"
                      style={{ width: "100%", height: "100%" }}
                    />
                    {item.mediaType === "video" ? (
                      <View className="absolute bottom-1.5 right-1.5 flex-row items-center gap-1 px-1.5 py-0.5 rounded bg-black/65">
                        <Play size={10} color="#fff" fill="#fff" />
                        {item.durationMs ? (
                          <Text className="text-[10px] font-medium text-white">
                            {formatDuration(item.durationMs)}
                          </Text>
                        ) : null}
                      </View>
                    ) : null}
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}
        </ScrollView>
      )}
    </SafeAreaView>
  );
}
