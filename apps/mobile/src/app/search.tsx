import {
  parseNaturalSearchQuery,
  type SearchFilter,
  type TimelineItem,
  type TripGroup,
} from "@photos/shared";
import { FlashList } from "@shopify/flash-list";
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { Image } from "expo-image";
import { router, useLocalSearchParams } from "expo-router";
import {
  Calendar,
  ChevronLeft,
  Compass,
  FileText,
  Heart,
  Images,
  MapPin,
  Play,
  ScanText,
  Search,
  Sparkles,
  Tag,
  Trash2,
  X,
} from "lucide-react-native";
import { type ReactNode, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { toast } from "sonner-native";
import { api } from "../api/client";
import { t } from "../i18n/es";
import { formatDuration } from "../lib/format";
import { isExploreZeroQueryState } from "../lib/story-player";
import { thumbhashPlaceholder } from "../lib/thumbhash-placeholder";
import { useDebouncedValue } from "../lib/use-debounced-value";
import { toUserMessage } from "../lib/user-message";
import { EmptyState } from "../ui";

const QUICK_NATURAL_EXAMPLES = ["playa 2023", "videos >50 MB", "Canon", "recibo", "vuelo", "IBAN"];

const FILTER_TYPES: { key: SearchFilter; label: string }[] = [
  { key: "all", label: t.search.all },
  { key: "photos", label: t.search.photos },
  { key: "videos", label: t.search.videos },
  { key: "favorites", label: t.search.favorites },
  { key: "screenshots", label: t.search.screenshots },
  { key: "documents", label: t.search.documents },
];

function ExploreCard({
  icon,
  title,
  subtitle,
  onPress,
  width,
}: {
  icon: ReactNode;
  title: string;
  subtitle?: string;
  onPress: () => void;
  width: number;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={{ width }}
      className="rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-3.5 gap-2 active:opacity-80"
      accessibilityRole="button"
    >
      {icon}
      <Text className="text-sm font-semibold text-neutral-900 dark:text-white">{title}</Text>
      {subtitle ? (
        <Text className="text-xs text-neutral-500 dark:text-neutral-400" numberOfLines={1}>
          {subtitle}
        </Text>
      ) : null}
    </Pressable>
  );
}

function ExploreHub({
  width,
  places,
  tags,
  trips,
  ocrPending,
  onQuickQuery,
  onTrip,
  onRunOcrBatch,
  onCity,
  onTag,
  onFilter,
  onDateRange,
}: {
  width: number;
  places: { city: string; count: number }[];
  tags: { tag: string; count: number }[];
  trips: TripGroup[];
  ocrPending: boolean;
  onQuickQuery: (q: string) => void;
  onTrip: (trip: TripGroup) => void;
  onRunOcrBatch: () => void;
  onCity: (city: string) => void;
  onTag: (tag: string) => void;
  onFilter: (filter: SearchFilter) => void;
  onDateRange: (range: "week" | "month") => void;
}) {
  const cardWidth = Math.max(140, (width - 44) / 2);
  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{ padding: 16, gap: 24 }}
      showsVerticalScrollIndicator={false}
    >
      {/* Ejemplos de búsqueda natural y OCR */}
      <View className="gap-2.5">
        <Text className="text-xs font-semibold uppercase tracking-wider text-neutral-500">
          {t.search.quickExamples}
        </Text>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8 }}
        >
          {QUICK_NATURAL_EXAMPLES.map((example) => (
            <Pressable
              key={example}
              onPress={() => onQuickQuery(example)}
              className="px-3 py-1.5 rounded-full bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 active:opacity-80"
            >
              <Text className="text-xs font-medium text-neutral-700 dark:text-neutral-300">
                {example}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      </View>

      {/* Recuerdos: Recap anual y Viajes automáticos */}
      <View className="gap-3">
        <View className="flex-row items-center justify-between">
          <Text className="text-base font-bold text-neutral-900 dark:text-white">
            {t.search.tripsSection}
          </Text>
          <Pressable
            onPress={() => router.push("/recap")}
            hitSlop={8}
            className="flex-row items-center gap-1"
          >
            <Sparkles size={14} color="#4f46e5" />
            <Text className="text-xs font-semibold text-accent">{t.search.openRecap}</Text>
          </Pressable>
        </View>

        <Pressable
          onPress={() => router.push("/recap")}
          className="flex-row items-center gap-3 rounded-2xl bg-indigo-600/10 dark:bg-indigo-500/15 border border-indigo-500/25 px-4 py-3.5 active:opacity-85"
        >
          <Sparkles size={22} color="#4f46e5" />
          <View className="flex-1">
            <Text className="text-sm font-bold text-indigo-700 dark:text-indigo-300">
              {t.search.openRecap}
            </Text>
            <Text className="text-xs text-neutral-600 dark:text-neutral-400">
              {t.search.openRecapHint}
            </Text>
          </View>
        </Pressable>

        {trips.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ gap: 10 }}
          >
            {trips.slice(0, 8).map((trip) => (
              <Pressable
                key={trip.id}
                onPress={() => onTrip(trip)}
                className="w-48 rounded-2xl overflow-hidden bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 active:opacity-85"
              >
                <View className="h-24 bg-neutral-200 dark:bg-neutral-800">
                  {trip.coverThumbUrl ? (
                    <Image
                      source={{ uri: trip.coverThumbUrl }}
                      placeholder={
                        trip.coverThumbhash ? { thumbhash: trip.coverThumbhash } : undefined
                      }
                      contentFit="cover"
                      style={{ width: "100%", height: "100%" }}
                    />
                  ) : null}
                  <View className="absolute top-2 left-2 px-2 py-0.5 rounded-full bg-black/60 flex-row items-center gap-1">
                    <Compass size={10} color="#fff" />
                    <Text className="text-[10px] font-medium text-white">
                      {t.memories.tripDays(trip.durationDays)}
                    </Text>
                  </View>
                </View>
                <View className="p-2.5 gap-0.5">
                  <Text
                    className="text-sm font-semibold text-neutral-900 dark:text-white"
                    numberOfLines={1}
                  >
                    {trip.title}
                  </Text>
                  <Text className="text-[11px] text-neutral-500" numberOfLines={1}>
                    {trip.startDate} · {t.memories.tripItems(trip.totalCount)}
                  </Text>
                </View>
              </Pressable>
            ))}
          </ScrollView>
        ) : null}
      </View>
      <View className="gap-3">
        <View className="flex-row items-center justify-between">
          <Text className="text-base font-bold text-neutral-900 dark:text-white">
            {t.search.places}
          </Text>
          <Pressable
            onPress={() => router.push("/map")}
            hitSlop={8}
            className="flex-row items-center gap-1"
          >
            <MapPin size={14} color="#4f46e5" />
            <Text className="text-xs font-semibold text-accent">{t.search.openMap}</Text>
          </Pressable>
        </View>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 10 }}
        >
          <Pressable
            onPress={() => router.push("/map")}
            className="w-36 h-28 rounded-2xl bg-accent/10 border border-accent/20 p-3 justify-between active:opacity-80"
          >
            <MapPin size={20} color="#4f46e5" />
            <Text className="text-sm font-semibold text-accent">{t.search.openMap}</Text>
          </Pressable>
          {places.map(({ city, count }) => (
            <Pressable
              key={city}
              onPress={() => onCity(city)}
              className="w-36 h-28 rounded-2xl bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 p-3 justify-between active:opacity-80"
            >
              <Text
                className="text-sm font-semibold text-neutral-900 dark:text-white"
                numberOfLines={1}
              >
                {city}
              </Text>
              <Text className="text-xs text-neutral-500">{t.search.cityCount(count)}</Text>
            </Pressable>
          ))}
        </ScrollView>
      </View>

      {tags.length > 0 ? (
        <View className="gap-3">
          <Text className="text-base font-bold text-neutral-900 dark:text-white">
            {t.search.aiTags}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            {tags.map(({ tag, count }) => (
              <Pressable
                key={tag}
                onPress={() => onTag(tag)}
                className="flex-row items-center gap-1 px-3 py-1.5 rounded-full bg-indigo-50 dark:bg-indigo-950/40 border border-indigo-200/60 dark:border-indigo-800/60 active:opacity-80"
              >
                <Tag size={12} color="#6366f1" />
                <Text className="text-xs font-medium text-indigo-700 dark:text-indigo-300">
                  #{tag} ({count})
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}

      <View className="gap-3">
        <Text className="text-base font-bold text-neutral-900 dark:text-white">
          {t.search.categories}
        </Text>
        <View className="flex-row flex-wrap gap-3">
          <ExploreCard
            icon={<Heart size={20} color="#f43f5e" />}
            title={t.search.favorites}
            onPress={() => onFilter("favorites")}
            width={cardWidth}
          />
          <ExploreCard
            icon={<Play size={20} color="#4f46e5" />}
            title={t.search.videos}
            onPress={() => onFilter("videos")}
            width={cardWidth}
          />
          <ExploreCard
            icon={<Images size={20} color="#4f46e5" />}
            title={t.search.photos}
            onPress={() => onFilter("photos")}
            width={cardWidth}
          />
          <ExploreCard
            icon={<Calendar size={20} color="#4f46e5" />}
            title={t.search.thisMonth}
            onPress={() => onDateRange("month")}
            width={cardWidth}
          />
        </View>
        <Pressable onPress={() => onDateRange("week")} className="self-start py-1">
          <Text className="text-xs font-semibold text-accent">{t.search.lastWeek}</Text>
        </Pressable>
      </View>

      <View className="gap-3">
        <Text className="text-base font-bold text-neutral-900 dark:text-white">
          {t.search.utilities}
        </Text>
        <Pressable
          onPress={onRunOcrBatch}
          disabled={ocrPending}
          className="flex-row items-center gap-3 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-4 py-3.5 active:opacity-80"
        >
          {ocrPending ? (
            <ActivityIndicator size="small" color="#4f46e5" />
          ) : (
            <ScanText size={20} color="#4f46e5" />
          )}
          <View className="flex-1">
            <Text className="text-sm font-semibold text-neutral-900 dark:text-white">
              {ocrPending ? t.search.ocrBatchRunning : t.search.ocrUtility}
            </Text>
            <Text className="text-xs text-neutral-500">{t.search.ocrUtilityHint}</Text>
          </View>
        </Pressable>
        <Pressable
          onPress={() => onFilter("documents")}
          className="flex-row items-center gap-3 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-4 py-3.5 active:opacity-80"
        >
          <FileText size={20} color="#0ea5e9" />
          <View className="flex-1">
            <Text className="text-sm font-semibold text-neutral-900 dark:text-white">
              {t.search.documents}
            </Text>
            <Text className="text-xs text-neutral-500">Recibos, facturas, boletos e IBAN</Text>
          </View>
        </Pressable>
        <Pressable
          onPress={() => router.push("/cleaner")}
          className="flex-row items-center gap-3 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-4 py-3.5 active:opacity-80"
        >
          <Sparkles size={20} color="#6366f1" />
          <View className="flex-1">
            <Text className="text-sm font-semibold text-neutral-900 dark:text-white">
              {t.search.cleaner}
            </Text>
            <Text className="text-xs text-neutral-500">{t.search.cleanerHint}</Text>
          </View>
        </Pressable>
        <Pressable
          onPress={() => router.push("/trash")}
          className="flex-row items-center gap-3 rounded-2xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-4 py-3.5 active:opacity-80"
        >
          <Trash2 size={20} color="#737373" />
          <View className="flex-1">
            <Text className="text-sm font-semibold text-neutral-900 dark:text-white">
              {t.search.trash}
            </Text>
            <Text className="text-xs text-neutral-500">{t.search.trashHint}</Text>
          </View>
        </Pressable>
      </View>
    </ScrollView>
  );
}

export default function SearchScreen() {
  const params = useLocalSearchParams<{
    q?: string;
    dateFrom?: string;
    dateTo?: string;
    label?: string;
  }>();
  const { width } = useWindowDimensions();
  const [searchText, setSearchText] = useState(params.q ?? "");
  const [selectedFilter, setSelectedFilter] = useState<SearchFilter>("all");
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [selectedCity, setSelectedCity] = useState<string | null>(null);
  const [selectedSize, setSelectedSize] = useState<"all" | "10mb" | "50mb">("all");
  const [dateRange, setDateRange] = useState<"all" | "week" | "month">("all");
  const [customDateRange, setCustomDateRange] = useState<{
    from: string;
    to: string;
    label: string;
  } | null>(
    params.dateFrom && params.dateTo
      ? {
          from: params.dateFrom,
          to: params.dateTo,
          label: params.label ?? `${params.dateFrom} → ${params.dateTo}`,
        }
      : null,
  );
  const debouncedSearchText = useDebouncedValue(searchText, 250);
  const parsedPreview = useMemo(() => parseNaturalSearchQuery(searchText), [searchText]);

  const tagsQuery = useQuery({
    queryKey: ["tags"],
    queryFn: () => api.tags(),
  });

  const placesQuery = useQuery({
    queryKey: ["places"],
    queryFn: () => api.places(),
  });

  const tripsQuery = useQuery({
    queryKey: ["trips"],
    queryFn: () => api.trips(),
  });

  const ocrBatchMutation = useMutation({
    mutationFn: () => api.ocrBatch(),
    onSuccess: (res) => {
      if (res.processed > 0) {
        toast.success(t.search.ocrBatchDone(res.processed));
      } else {
        toast.info(t.search.ocrBatchEmpty);
      }
    },
    onError: (err: Error) => toast.error(toUserMessage(err, t.viewer.ocrFailed)),
  });

  const minBytes =
    selectedSize === "10mb" ? 10_000_000 : selectedSize === "50mb" ? 50_000_000 : undefined;
  const daysAgo = (days: number) =>
    new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const dateFrom =
    customDateRange?.from ??
    (dateRange === "week" ? daysAgo(7) : dateRange === "month" ? daysAgo(30) : undefined);
  const dateTo = customDateRange?.to;
  const showExploreHub =
    selectedSize === "all" &&
    !customDateRange &&
    isExploreZeroQueryState({
      debouncedSearch: debouncedSearchText,
      selectedMediaType: selectedFilter === "all" ? null : selectedFilter,
      selectedTag,
      selectedCountry: null,
      selectedCity,
      dateRange,
    });

  const searchQuery = useInfiniteQuery({
    queryKey: [
      "search",
      debouncedSearchText,
      selectedFilter,
      selectedTag,
      selectedCity,
      selectedSize,
      dateRange,
      customDateRange?.from ?? null,
      customDateRange?.to ?? null,
    ],
    queryFn: ({ pageParam }) =>
      api.search({
        q: debouncedSearchText.trim() || undefined,
        tag: selectedTag || undefined,
        city: selectedCity || undefined,
        filter: selectedFilter,
        dateFrom,
        dateTo,
        minBytes,
        cursor: pageParam,
        limit: 60,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
    enabled: !showExploreHub,
  });

  const numColumns = width > 768 ? 5 : 3;
  const gap = 3;
  const itemSize = (width - gap * (numColumns - 1)) / numColumns;

  const results = searchQuery.data?.pages.flatMap((page) => page.items) ?? [];
  const totalMatches = searchQuery.data?.pages[0]?.totalMatches ?? 0;
  const availableTags = tagsQuery.data?.tags ?? [];
  const availablePlaces = placesQuery.data?.places ?? [];
  const availableTrips = tripsQuery.data?.trips ?? [];

  return (
    <SafeAreaView className="flex-1 bg-neutral-50 dark:bg-black" edges={["top", "bottom"]}>
      {/* Barra de búsqueda */}
      <View className="flex-row items-center gap-2 px-3 py-2 border-b border-neutral-200/50 dark:border-neutral-900">
        <Pressable
          onPress={() => router.back()}
          hitSlop={12}
          accessibilityLabel="Volver"
          className="p-1 rounded-full active:bg-neutral-200 dark:active:bg-neutral-800"
        >
          <ChevronLeft size={26} color="#737373" />
        </Pressable>

        <View className="flex-1 flex-row items-center bg-neutral-200/70 dark:bg-neutral-800 rounded-2xl px-3 py-2 gap-2">
          <Search size={18} color="#737373" />
          <TextInput
            className="flex-1 text-base text-neutral-900 dark:text-white py-0"
            placeholder={t.search.placeholder}
            placeholderTextColor="#737373"
            value={searchText}
            onChangeText={(value) => {
              setSearchText(value);
              setSelectedCity(null);
            }}
            returnKeyType="search"
          />
          {searchQuery.isFetching ? <ActivityIndicator size="small" color="#4f46e5" /> : null}
          {searchText.length > 0 ? (
            <Pressable
              onPress={() => {
                setSearchText("");
                setSelectedCity(null);
              }}
              hitSlop={8}
              accessibilityLabel="Limpiar texto"
            >
              <X size={16} color="#737373" />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Chips detectados por búsqueda natural */}
      {parsedPreview.chips.length > 0 ? (
        <View className="flex-row flex-wrap items-center gap-1.5 px-3 py-1.5 bg-indigo-50/70 dark:bg-indigo-950/30 border-b border-indigo-200/40 dark:border-indigo-900/40">
          <Sparkles size={12} color="#6366f1" />
          {parsedPreview.chips.map((chip) => (
            <View
              key={chip}
              className="px-2 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-900/60"
            >
              <Text className="text-[11px] font-semibold text-indigo-700 dark:text-indigo-200">
                {chip}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {/* Filtros de Tipo y Tamaño */}
      {showExploreHub ? null : (
        <View className="py-2.5 border-b border-neutral-100 dark:border-neutral-900">
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="px-3 gap-2"
          >
            {FILTER_TYPES.map(({ key, label }) => {
              const isSelected = selectedFilter === key;
              return (
                <Pressable
                  key={key}
                  onPress={() => setSelectedFilter(key)}
                  className={`px-3 py-1.5 rounded-full border ${
                    isSelected
                      ? "bg-accent border-accent"
                      : "border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900"
                  }`}
                >
                  <Text
                    className={`text-xs font-semibold ${
                      isSelected ? "text-white" : "text-neutral-700 dark:text-neutral-300"
                    }`}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}

            <View className="w-px h-5 bg-neutral-300 dark:bg-neutral-700 self-center mx-1" />

            {/* Filtro por tamaño */}
            <Pressable
              onPress={() => setSelectedSize((prev) => (prev === "10mb" ? "all" : "10mb"))}
              className={`px-3 py-1.5 rounded-full border ${
                selectedSize === "10mb"
                  ? "bg-accent border-accent"
                  : "border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900"
              }`}
            >
              <Text
                className={`text-xs font-semibold ${
                  selectedSize === "10mb" ? "text-white" : "text-neutral-700 dark:text-neutral-300"
                }`}
              >
                {t.search.moreThan10MB}
              </Text>
            </Pressable>

            <Pressable
              onPress={() => setSelectedSize((prev) => (prev === "50mb" ? "all" : "50mb"))}
              className={`px-3 py-1.5 rounded-full border ${
                selectedSize === "50mb"
                  ? "bg-accent border-accent"
                  : "border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900"
              }`}
            >
              <Text
                className={`text-xs font-semibold ${
                  selectedSize === "50mb" ? "text-white" : "text-neutral-700 dark:text-neutral-300"
                }`}
              >
                {t.search.moreThan50MB}
              </Text>
            </Pressable>

            {customDateRange ? (
              <Pressable
                onPress={() => setCustomDateRange(null)}
                className="px-3 py-1.5 rounded-full border bg-accent/10 border-accent/30 flex-row items-center gap-1"
              >
                <Compass size={12} color="#4f46e5" />
                <Text className="text-xs font-semibold text-accent">{customDateRange.label}</Text>
                <X size={12} color="#4f46e5" />
              </Pressable>
            ) : null}

            {dateRange !== "all" ? (
              <Pressable
                onPress={() => setDateRange("all")}
                className="px-3 py-1.5 rounded-full border bg-accent/10 border-accent/30 flex-row items-center gap-1"
              >
                <Text className="text-xs font-semibold text-accent">
                  {dateRange === "month" ? t.search.thisMonth : t.search.lastWeek}
                </Text>
                <X size={12} color="#4f46e5" />
              </Pressable>
            ) : null}
          </ScrollView>

          {/* Fila de lugares si existen */}
          {availablePlaces.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerClassName="px-3 gap-1.5 pt-2"
            >
              <View className="flex-row items-center mr-1">
                <MapPin size={13} color="#4f46e5" />
              </View>
              {availablePlaces.map(({ city, count }) => {
                const isSelected = selectedCity === city;
                return (
                  <Pressable
                    key={city}
                    onPress={() => {
                      const next = selectedCity === city ? null : city;
                      setSelectedCity(next);
                      setSearchText(next ?? "");
                    }}
                    className={`px-2.5 py-1 rounded-lg border flex-row items-center gap-1 ${
                      isSelected
                        ? "bg-accent/20 border-accent"
                        : "border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-850"
                    }`}
                  >
                    <Text
                      className={`text-xs font-medium ${
                        isSelected
                          ? "text-accent font-bold"
                          : "text-neutral-600 dark:text-neutral-400"
                      }`}
                    >
                      📍 {city} ({count})
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          {/* Fila de etiquetas del usuario si existen */}
          {availableTags.length > 0 ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerClassName="px-3 gap-1.5 pt-2"
            >
              <View className="flex-row items-center mr-1">
                <Tag size={13} color="#737373" />
              </View>
              {availableTags.map(({ tag, count }) => {
                const isSelected = selectedTag === tag;
                return (
                  <Pressable
                    key={tag}
                    onPress={() => setSelectedTag((prev) => (prev === tag ? null : tag))}
                    className={`px-2.5 py-1 rounded-lg border ${
                      isSelected
                        ? "bg-accent/20 border-accent"
                        : "border-neutral-200 dark:border-neutral-800 bg-neutral-100 dark:bg-neutral-850"
                    }`}
                  >
                    <Text
                      className={`text-xs font-medium ${
                        isSelected
                          ? "text-accent font-bold"
                          : "text-neutral-600 dark:text-neutral-400"
                      }`}
                    >
                      #{tag} ({count})
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}
        </View>
      )}

      {/* Resultados de búsqueda */}
      {showExploreHub ? (
        <ExploreHub
          width={width}
          places={availablePlaces}
          tags={availableTags}
          trips={availableTrips}
          ocrPending={ocrBatchMutation.isPending}
          onQuickQuery={(q) => setSearchText(q)}
          onTrip={(trip) =>
            setCustomDateRange({
              from: trip.startDate,
              to: trip.endDate,
              label: trip.title,
            })
          }
          onRunOcrBatch={() => ocrBatchMutation.mutate()}
          onCity={(city) => {
            setSelectedCity(city);
            setSearchText(city);
          }}
          onTag={(tag) => setSelectedTag(tag)}
          onFilter={(filter) => setSelectedFilter(filter)}
          onDateRange={(range) => setDateRange(range)}
        />
      ) : searchQuery.isPending ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator size="large" color="#4f46e5" />
        </View>
      ) : results.length === 0 ? (
        <View className="flex-1 justify-center px-6">
          <EmptyState
            title={t.search.emptyTitle}
            body={t.search.emptyBody}
            actionLabel={t.search.clear}
            action={() => {
              setSearchText("");
              setSelectedFilter("all");
              setSelectedTag(null);
              setSelectedCity(null);
              setSelectedSize("all");
              setDateRange("all");
              setCustomDateRange(null);
            }}
          />
        </View>
      ) : (
        <View className="flex-1">
          <View className="px-3 py-1.5 flex-row justify-between items-center">
            <Text className="text-xs font-medium text-neutral-500">
              {t.search.resultsCount(totalMatches)}
            </Text>
            {selectedTag ? (
              <Pressable
                onPress={() => setSelectedTag(null)}
                className="flex-row items-center gap-1"
              >
                <Text className="text-xs text-accent">Quitar etiqueta #{selectedTag}</Text>
                <X size={12} color="#4f46e5" />
              </Pressable>
            ) : null}
          </View>

          <FlashList
            data={results}
            keyExtractor={(item) => item.id}
            numColumns={numColumns}
            key={`${debouncedSearchText}|${selectedFilter}|${selectedTag ?? ""}|${selectedCity ?? ""}|${selectedSize}|${dateRange}|${numColumns}`}
            onEndReached={() => {
              if (searchQuery.hasNextPage && !searchQuery.isFetchingNextPage) {
                void searchQuery.fetchNextPage();
              }
            }}
            onEndReachedThreshold={0.6}
            ListFooterComponent={
              searchQuery.isFetchingNextPage ? (
                <View className="py-4 items-center">
                  <ActivityIndicator color="#4f46e5" />
                </View>
              ) : null
            }
            renderItem={({ item }: { item: TimelineItem }) => (
              <Pressable
                style={{ width: itemSize, height: itemSize, margin: gap / 2 }}
                onPress={() =>
                  router.navigate({
                    pathname: "/media/[id]",
                    params: {
                      id: item.id,
                      mediaType: item.mediaType,
                      durationMs: item.durationMs != null ? String(item.durationMs) : "",
                      width: String(item.width),
                      height: String(item.height),
                      thumbhash: item.thumbhash,
                    },
                  })
                }
                className="bg-neutral-200 dark:bg-neutral-900 overflow-hidden"
                accessibilityRole="button"
              >
                <Image
                  source={{ uri: item.thumbUrl }}
                  placeholder={thumbhashPlaceholder(item.thumbhash)}
                  style={{ width: "100%", height: "100%" }}
                  contentFit="cover"
                  transition={200}
                />
                {item.mediaType === "video" ? (
                  <View className="absolute bottom-1 right-1 bg-black/60 backdrop-blur-md rounded-md px-1.5 py-0.5 flex-row items-center gap-1">
                    <Play size={10} color="#fff" fill="#fff" />
                    {item.durationMs ? (
                      <Text className="text-white text-[10px] font-medium">
                        {formatDuration(item.durationMs)}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
                {item.isFavorite ? (
                  <View className="absolute bottom-1.5 left-1.5 bg-black/50 rounded-full p-1 shadow-sm">
                    <Heart size={12} color="#f43f5e" fill="#f43f5e" />
                  </View>
                ) : null}
              </Pressable>
            )}
          />
        </View>
      )}
    </SafeAreaView>
  );
}
