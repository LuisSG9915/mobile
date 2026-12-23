export type MemoryMediaRow = {
  id: string;
  sha256: string;
  mediaType: "photo" | "video";
  takenAt: number;
  dateGroup: string;
  width: number;
  height: number;
  durationMs: number | null;
  isFavorite: boolean;
  isScreenshot: boolean;
  isDocument: boolean;
  thumbhash: string;
  r2KeyThumb: string;
  fileSize: number;
  latitude: number | null;
  longitude: number | null;
  city: string | null;
  country: string | null;
  cameraMake: string | null;
  cameraModel: string | null;
};

export type DetectedTrip = {
  id: string;
  title: string;
  country: string | null;
  cities: string[];
  startDate: string;
  endDate: string;
  durationDays: number;
  photoCount: number;
  videoCount: number;
  totalCount: number;
  cover: MemoryMediaRow;
  centerLat: number | null;
  centerLng: number | null;
  previewItems: MemoryMediaRow[];
};

const MONTH_NAMES_ES = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre",
];

/** Distancia gran círculo en kilómetros entre dos puntos WGS-84. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function diffDaysUtc(startYmd: string, endYmd: string): number {
  const a = Date.parse(`${startYmd}T00:00:00Z`);
  const b = Date.parse(`${endYmd}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

type HomeLocation = {
  lat: number | null;
  lng: number | null;
  city: string | null;
};

/**
 * Infiere la residencia habitual ("casa") del usuario a partir del clúster
 * geográfico (~25 km) con más días distintos de actividad.
 */
export function inferHomeLocation(rows: MemoryMediaRow[]): HomeLocation | null {
  type Bucket = {
    days: Set<string>;
    latSum: number;
    lngSum: number;
    coordCount: number;
    cities: Map<string, number>;
  };

  const buckets = new Map<string, Bucket>();
  const allDays = new Set<string>();

  for (const r of rows) {
    const hasCoords = r.latitude != null && r.longitude != null;
    if (!hasCoords && !r.city) continue;
    allDays.add(r.dateGroup);

    const key = hasCoords
      ? `${Math.round((r.latitude as number) * 4) / 4},${Math.round((r.longitude as number) * 4) / 4}`
      : `city:${(r.city ?? "").toLowerCase()}`;

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { days: new Set(), latSum: 0, lngSum: 0, coordCount: 0, cities: new Map() };
      buckets.set(key, bucket);
    }
    bucket.days.add(r.dateGroup);
    if (hasCoords) {
      bucket.latSum += r.latitude as number;
      bucket.lngSum += r.longitude as number;
      bucket.coordCount += 1;
    }
    if (r.city) {
      bucket.cities.set(r.city, (bucket.cities.get(r.city) ?? 0) + 1);
    }
  }

  if (buckets.size === 0 || allDays.size < 3) return null;

  let best: Bucket | null = null;
  for (const bucket of buckets.values()) {
    if (!best || bucket.days.size > best.days.size) {
      best = bucket;
    }
  }

  if (!best) return null;
  // Exigimos al menos 3 días distintos y >= 25 % de los días con ubicación
  if (best.days.size < 3 || best.days.size / allDays.size < 0.25) {
    return null;
  }

  let topCity: string | null = null;
  let topCityCount = 0;
  for (const [city, count] of best.cities.entries()) {
    if (count > topCityCount) {
      topCity = city;
      topCityCount = count;
    }
  }

  return {
    lat: best.coordCount > 0 ? best.latSum / best.coordCount : null,
    lng: best.coordCount > 0 ? best.lngSum / best.coordCount : null,
    city: topCity,
  };
}

function isAwayFromHome(row: MemoryMediaRow, home: HomeLocation, homeRadiusKm: number): boolean {
  if (row.latitude != null && row.longitude != null && home.lat != null && home.lng != null) {
    return haversineKm(row.latitude, row.longitude, home.lat, home.lng) > homeRadiusKm;
  }
  if (row.city && home.city) {
    return row.city.trim().toLowerCase() !== home.city.trim().toLowerCase();
  }
  return false;
}

function formatTripTitle(cities: string[], startDate: string): string {
  if (cities.length === 1) return cities[0];
  if (cities.length >= 2) return `${cities[0]} y ${cities[1]}`;
  const year = startDate.slice(0, 4);
  const monthIdx = Number.parseInt(startDate.slice(5, 7), 10) - 1;
  const monthName = MONTH_NAMES_ES[monthIdx] ?? "";
  return monthName ? `Viaje de ${monthName} ${year}` : `Viaje ${year}`;
}

function pickCover(items: MemoryMediaRow[]): MemoryMediaRow {
  const clean = items.filter((i) => !i.isScreenshot && !i.isDocument);
  const pool = clean.length > 0 ? clean : items;
  const fav =
    pool.find((i) => i.isFavorite && i.mediaType === "photo") ?? pool.find((i) => i.isFavorite);
  if (fav) return fav;
  const photos = pool.filter((i) => i.mediaType === "photo");
  const target = photos.length > 0 ? photos : pool;
  return target[Math.floor(target.length / 2)];
}

function samplePreviewItems(items: MemoryMediaRow[], maxCount = 6): MemoryMediaRow[] {
  const clean = items.filter((i) => !i.isScreenshot && !i.isDocument);
  const pool = clean.length > 0 ? clean : items;
  if (pool.length <= maxCount) return pool;
  const picked: MemoryMediaRow[] = [];
  const step = (pool.length - 1) / (maxCount - 1);
  for (let i = 0; i < maxCount; i++) {
    picked.push(pool[Math.round(i * step)]);
  }
  return picked;
}

/**
 * Agrupa fotos/videos geolocalizados en viajes automáticos usando distancia
 * respecto a la residencia habitual y saltos temporales/espaciales.
 */
export function detectTrips(
  rows: MemoryMediaRow[],
  opts?: { homeRadiusKm?: number; maxGapDays?: number; minPhotos?: number },
): { homeCity: string | null; trips: DetectedTrip[] } {
  const homeRadiusKm = opts?.homeRadiusKm ?? 80;
  const maxGapDays = opts?.maxGapDays ?? 4;
  const minPhotos = opts?.minPhotos ?? 3;

  const located = rows
    .filter((r) => (r.latitude != null && r.longitude != null) || Boolean(r.city))
    .sort((a, b) => a.takenAt - b.takenAt || a.id.localeCompare(b.id));

  if (located.length < minPhotos) {
    return { homeCity: null, trips: [] };
  }

  const home = inferHomeLocation(located);
  const clusters: MemoryMediaRow[][] = [];
  let current: MemoryMediaRow[] = [];

  for (const row of located) {
    if (home) {
      const away = isAwayFromHome(row, home, homeRadiusKm);
      if (!away) {
        if (current.length > 0) {
          clusters.push(current);
          current = [];
        }
        continue;
      }
      const prev = current[current.length - 1];
      if (prev && diffDaysUtc(prev.dateGroup, row.dateGroup) > maxGapDays) {
        clusters.push(current);
        current = [row];
      } else {
        current.push(row);
      }
    } else {
      // Sin "casa" clara (ej. usuario con pocas fotos o solo viajes): agrupa por salto temporal/espacial
      const prev = current[current.length - 1];
      if (!prev) {
        current.push(row);
        continue;
      }
      const gapDays = diffDaysUtc(prev.dateGroup, row.dateGroup);
      const distKm =
        prev.latitude != null &&
        prev.longitude != null &&
        row.latitude != null &&
        row.longitude != null
          ? haversineKm(prev.latitude, prev.longitude, row.latitude, row.longitude)
          : 0;
      if (gapDays > maxGapDays || distKm > 150) {
        clusters.push(current);
        current = [row];
      } else {
        current.push(row);
      }
    }
  }
  if (current.length > 0) clusters.push(current);

  const trips: DetectedTrip[] = [];
  for (const cluster of clusters) {
    if (cluster.length < minPhotos) continue;

    const cityCounts = new Map<string, number>();
    const countryCounts = new Map<string, number>();
    let latSum = 0;
    let lngSum = 0;
    let coordCount = 0;
    let photoCount = 0;
    let videoCount = 0;

    for (const item of cluster) {
      if (item.mediaType === "video") videoCount++;
      else photoCount++;
      if (item.city) cityCounts.set(item.city, (cityCounts.get(item.city) ?? 0) + 1);
      if (item.country) countryCounts.set(item.country, (countryCounts.get(item.country) ?? 0) + 1);
      if (item.latitude != null && item.longitude != null) {
        latSum += item.latitude;
        lngSum += item.longitude;
        coordCount++;
      }
    }

    const cities = Array.from(cityCounts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([c]) => c);
    const country = Array.from(countryCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

    const startDate = cluster[0].dateGroup;
    const endDate = cluster[cluster.length - 1].dateGroup;
    const durationDays = Math.max(1, diffDaysUtc(startDate, endDate) + 1);

    trips.push({
      id: `trip-${startDate}-${endDate}-${trips.length}`,
      title: formatTripTitle(cities, startDate),
      country,
      cities,
      startDate,
      endDate,
      durationDays,
      photoCount,
      videoCount,
      totalCount: cluster.length,
      cover: pickCover(cluster),
      centerLat: coordCount > 0 ? Math.round((latSum / coordCount) * 10000) / 10000 : null,
      centerLng: coordCount > 0 ? Math.round((lngSum / coordCount) * 10000) / 10000 : null,
      previewItems: samplePreviewItems(cluster, 6),
    });
  }

  trips.sort((a, b) => b.startDate.localeCompare(a.startDate));
  return { homeCity: home?.city ?? null, trips };
}

export type AnnualRecapStats = {
  year: number;
  totalPhotos: number;
  totalVideos: number;
  totalCount: number;
  favoritesCount: number;
  totalBytes: number;
  activeDays: number;
  countriesCount: number;
  busiestMonth: { month: string; count: number } | null;
  monthlyCounts: Array<{ month: string; count: number }>;
  topCities: Array<{ city: string; country: string | null; count: number }>;
  topCameras: Array<{ name: string; count: number }>;
  highlights: MemoryMediaRow[];
};

function formatCameraName(make: string | null, model: string | null): string | null {
  const m1 = make?.trim() ?? "";
  const m2 = model?.trim() ?? "";
  if (!m1 && !m2) return null;
  if (m1 && m2) {
    return m2.toLowerCase().startsWith(m1.toLowerCase()) ? m2 : `${m1} ${m2}`;
  }
  return m2 || m1;
}

/**
 * Construye las estadísticas y momentos destacados del recap anual a partir de
 * los elementos del año indicado.
 */
export function buildAnnualRecap(yearRows: MemoryMediaRow[], year: number): AnnualRecapStats {
  let totalPhotos = 0;
  let totalVideos = 0;
  let favoritesCount = 0;
  let totalBytes = 0;
  const activeDays = new Set<string>();
  const countries = new Set<string>();
  const monthMap = new Map<string, number>();
  const cityMap = new Map<string, { city: string; country: string | null; count: number }>();
  const cameraMap = new Map<string, number>();

  for (let m = 1; m <= 12; m++) {
    monthMap.set(`${year}-${String(m).padStart(2, "0")}`, 0);
  }

  for (const r of yearRows) {
    if (r.mediaType === "video") totalVideos++;
    else totalPhotos++;
    if (r.isFavorite) favoritesCount++;
    totalBytes += r.fileSize;
    activeDays.add(r.dateGroup);

    const ym = r.dateGroup.slice(0, 7);
    if (monthMap.has(ym)) {
      monthMap.set(ym, (monthMap.get(ym) ?? 0) + 1);
    }

    if (r.country) countries.add(r.country);
    if (r.city) {
      const key = `${r.city.toLowerCase()}|${(r.country ?? "").toLowerCase()}`;
      const existing = cityMap.get(key);
      if (existing) existing.count++;
      else cityMap.set(key, { city: r.city, country: r.country, count: 1 });
    }

    const cam = formatCameraName(r.cameraMake, r.cameraModel);
    if (cam) {
      cameraMap.set(cam, (cameraMap.get(cam) ?? 0) + 1);
    }
  }

  const monthlyCounts = Array.from(monthMap.entries()).map(([month, count]) => ({ month, count }));
  let busiestMonth: { month: string; count: number } | null = null;
  for (const m of monthlyCounts) {
    if (m.count > 0 && (!busiestMonth || m.count > busiestMonth.count)) {
      busiestMonth = m;
    }
  }

  const topCities = Array.from(cityMap.values())
    .sort((a, b) => b.count - a.count || a.city.localeCompare(b.city))
    .slice(0, 5);

  const topCameras = Array.from(cameraMap.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 3);

  // Curar hasta 24 momentos destacados: prioriza favoritos y reparte por mes
  const nonDocs = yearRows.filter((r) => !r.isScreenshot && !r.isDocument);
  const candidatePool = nonDocs.length > 0 ? nonDocs : yearRows;
  const highlights: MemoryMediaRow[] = [];
  const seenIds = new Set<string>();

  const favorites = candidatePool.filter((r) => r.isFavorite).sort((a, b) => a.takenAt - b.takenAt);
  for (const fav of favorites.slice(0, 16)) {
    highlights.push(fav);
    seenIds.add(fav.id);
  }

  if (highlights.length < 24) {
    const byMonth = new Map<string, MemoryMediaRow[]>();
    for (const r of candidatePool) {
      if (seenIds.has(r.id)) continue;
      const ym = r.dateGroup.slice(0, 7);
      const list = byMonth.get(ym) ?? [];
      list.push(r);
      byMonth.set(ym, list);
    }
    const months = Array.from(byMonth.keys()).sort();
    let round = 0;
    while (highlights.length < 24 && months.length > 0) {
      let addedInRound = false;
      for (const ym of months) {
        if (highlights.length >= 24) break;
        const list = byMonth.get(ym);
        if (!list || round >= list.length) continue;
        // Elegir de forma distribuida dentro del mes
        const idx =
          round === 0
            ? Math.floor(list.length / 2)
            : (Math.floor(list.length / 2) + round) % list.length;
        const picked = list[idx];
        if (picked && !seenIds.has(picked.id)) {
          highlights.push(picked);
          seenIds.add(picked.id);
          addedInRound = true;
        }
      }
      if (!addedInRound) break;
      round++;
    }
  }

  highlights.sort((a, b) => a.takenAt - b.takenAt);

  return {
    year,
    totalPhotos,
    totalVideos,
    totalCount: yearRows.length,
    favoritesCount,
    totalBytes,
    activeDays: activeDays.size,
    countriesCount: countries.size,
    busiestMonth,
    monthlyCounts,
    topCities,
    topCameras,
    highlights,
  };
}
