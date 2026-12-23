export type NaturalSearchFilterType =
  | "photos"
  | "videos"
  | "favorites"
  | "screenshots"
  | "documents";

export type ParsedNaturalSearch = {
  /** Texto libre restante para FTS5 (sin operadores ni filtros extraídos). */
  textQuery: string;
  filter?: NaturalSearchFilterType;
  dateFrom?: string;
  dateTo?: string;
  minBytes?: number;
  maxBytes?: number;
  camera?: string;
  /** Etiquetas legibles en español para mostrar en la UI qué interpretó la búsqueda. */
  chips: string[];
};

const MONTHS_ES: Record<string, { num: number; label: string }> = {
  enero: { num: 1, label: "Enero" },
  ene: { num: 1, label: "Enero" },
  febrero: { num: 2, label: "Febrero" },
  feb: { num: 2, label: "Febrero" },
  marzo: { num: 3, label: "Marzo" },
  mar: { num: 3, label: "Marzo" },
  abril: { num: 4, label: "Abril" },
  abr: { num: 4, label: "Abril" },
  mayo: { num: 5, label: "Mayo" },
  may: { num: 5, label: "Mayo" },
  junio: { num: 6, label: "Junio" },
  jun: { num: 6, label: "Junio" },
  julio: { num: 7, label: "Julio" },
  jul: { num: 7, label: "Julio" },
  agosto: { num: 8, label: "Agosto" },
  ago: { num: 8, label: "Agosto" },
  septiembre: { num: 9, label: "Septiembre" },
  setiembre: { num: 9, label: "Septiembre" },
  sep: { num: 9, label: "Septiembre" },
  sept: { num: 9, label: "Septiembre" },
  octubre: { num: 10, label: "Octubre" },
  oct: { num: 10, label: "Octubre" },
  noviembre: { num: 11, label: "Noviembre" },
  nov: { num: 11, label: "Noviembre" },
  diciembre: { num: 12, label: "Diciembre" },
  dic: { num: 12, label: "Diciembre" },
};

const SEASONS_ES: Record<string, { startMonth: number; endMonth: number; label: string }> = {
  primavera: { startMonth: 3, endMonth: 5, label: "Primavera" },
  verano: { startMonth: 6, endMonth: 8, label: "Verano" },
  otono: { startMonth: 9, endMonth: 11, label: "Otoño" },
  invierno: { startMonth: 12, endMonth: 2, label: "Invierno" },
};

const KNOWN_CAMERAS: Record<string, string> = {
  canon: "Canon",
  nikon: "Nikon",
  sony: "Sony",
  fujifilm: "Fujifilm",
  fuji: "Fujifilm",
  leica: "Leica",
  olympus: "Olympus",
  panasonic: "Panasonic",
  lumix: "Lumix",
  gopro: "GoPro",
  dji: "DJI",
  iphone: "iPhone",
  pixel: "Pixel",
  samsung: "Samsung",
  xiaomi: "Xiaomi",
  huawei: "Huawei",
  hasselblad: "Hasselblad",
  pentax: "Pentax",
  ricoh: "Ricoh",
  oneplus: "OnePlus",
  motorola: "Motorola",
};

const FILTER_KEYWORDS: Record<string, { filter: NaturalSearchFilterType; label: string }> = {
  video: { filter: "videos", label: "Videos" },
  videos: { filter: "videos", label: "Videos" },
  foto: { filter: "photos", label: "Fotos" },
  fotos: { filter: "photos", label: "Fotos" },
  imagen: { filter: "photos", label: "Fotos" },
  imagenes: { filter: "photos", label: "Fotos" },
  favorito: { filter: "favorites", label: "Favoritos" },
  favoritos: { filter: "favorites", label: "Favoritos" },
  favorita: { filter: "favorites", label: "Favoritos" },
  favoritas: { filter: "favorites", label: "Favoritos" },
  fav: { filter: "favorites", label: "Favoritos" },
  favs: { filter: "favorites", label: "Favoritos" },
  captura: { filter: "screenshots", label: "Capturas" },
  capturas: { filter: "screenshots", label: "Capturas" },
  screenshot: { filter: "screenshots", label: "Capturas" },
  screenshots: { filter: "screenshots", label: "Capturas" },
  pantallazo: { filter: "screenshots", label: "Capturas" },
  pantallazos: { filter: "screenshots", label: "Capturas" },
  documento: { filter: "documents", label: "Documentos" },
  documentos: { filter: "documents", label: "Documentos" },
  doc: { filter: "documents", label: "Documentos" },
  docs: { filter: "documents", label: "Documentos" },
};

function stripDiacritics(input: string): string {
  return input.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcDate(d: Date): string {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function lastDayOfMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function toBytes(value: number, unitRaw: string): number {
  const unit = unitRaw.toLowerCase();
  if (unit === "gb" || unit === "g") return Math.round(value * 1_000_000_000);
  if (unit === "gib") return Math.round(value * 1_073_741_824);
  if (unit === "mb" || unit === "m") return Math.round(value * 1_000_000);
  if (unit === "mib") return Math.round(value * 1_048_576);
  if (unit === "kb" || unit === "k") return Math.round(value * 1_000);
  if (unit === "kib") return Math.round(value * 1_024);
  return Math.round(value);
}

function formatSizeChip(op: ">" | "<", value: number, unitRaw: string): string {
  const unit = unitRaw.toUpperCase();
  const displayUnit = unit === "G" ? "GB" : unit === "M" ? "MB" : unit === "K" ? "KB" : unit;
  return `${op} ${value} ${displayUnit}`;
}

/**
 * Interpreta una consulta en lenguaje natural en español/inglés
 * (ej. "playa 2023", "videos >50 MB", "Canon", "capturas recibo")
 * extrayendo filtros estructurados y dejando el texto libre para FTS5.
 */
export function parseNaturalSearchQuery(raw: string, now = new Date()): ParsedNaturalSearch {
  let working = raw.trim();
  const result: ParsedNaturalSearch = { textQuery: "", chips: [] };
  if (!working) return result;

  // 1. Tamaño: ">50 MB", ">= 100MB", "< 5 MB", "más de 50 mb", "menos de 10 mb"
  const sizeSymbolRe = /(>=?|<=?)\s*(\d+(?:[.,]\d+)?)\s*(gib|mib|kib|gb|mb|kb|g|m|k|b)\b/gi;
  working = working.replace(sizeSymbolRe, (_match, opRaw: string, numRaw: string, unit: string) => {
    const num = Number.parseFloat(numRaw.replace(",", "."));
    if (!Number.isFinite(num) || num < 0) return "";
    const bytes = toBytes(num, unit);
    if (opRaw.startsWith(">")) {
      result.minBytes = bytes;
      result.chips.push(formatSizeChip(">", num, unit));
    } else {
      result.maxBytes = bytes;
      result.chips.push(formatSizeChip("<", num, unit));
    }
    return " ";
  });

  const sizeWordsRe =
    /\b(m[aá]s\s+de|mayor(?:es)?\s+(?:a|de|que)|menos\s+de|menor(?:es)?\s+(?:a|de|que))\s+(\d+(?:[.,]\d+)?)\s*(gib|mib|kib|gb|mb|kb)\b/gi;
  working = working.replace(
    sizeWordsRe,
    (_match, phraseRaw: string, numRaw: string, unit: string) => {
      const num = Number.parseFloat(numRaw.replace(",", "."));
      if (!Number.isFinite(num) || num < 0) return "";
      const bytes = toBytes(num, unit);
      const norm = stripDiacritics(phraseRaw.toLowerCase());
      if (norm.startsWith("mas") || norm.startsWith("mayor")) {
        result.minBytes = bytes;
        result.chips.push(formatSizeChip(">", num, unit));
      } else {
        result.maxBytes = bytes;
        result.chips.push(formatSizeChip("<", num, unit));
      }
      return " ";
    },
  );

  // 2. Cámara explícita: "camara:Canon", "cámara:sony"
  working = working.replace(/\bc[aá]mara\s*:\s*([^\s]+)/gi, (_m, val: string) => {
    if (!result.camera && val.trim()) {
      result.camera = val.trim();
      result.chips.push(`Cámara: ${val.trim()}`);
    }
    return " ";
  });
  working = working.replace(/\bcamera\s*:\s*([^\s]+)/gi, (_m, val: string) => {
    if (!result.camera && val.trim()) {
      result.camera = val.trim();
      result.chips.push(`Cámara: ${val.trim()}`);
    }
    return " ";
  });

  // 3. Fechas relativas en español
  const currentYear = now.getUTCFullYear();
  const currentMonth = now.getUTCMonth() + 1;
  const todayStr = formatUtcDate(now);

  const relativeRules: Array<{
    re: RegExp;
    apply: () => { from: string; to: string; label: string };
  }> = [
    {
      re: /\b(este\s+a[nñ]o)\b/gi,
      apply: () => ({
        from: `${currentYear}-01-01`,
        to: `${currentYear}-12-31`,
        label: `Año ${currentYear}`,
      }),
    },
    {
      re: /\b(a[nñ]o\s+pasado|el\s+a[nñ]o\s+pasado)\b/gi,
      apply: () => ({
        from: `${currentYear - 1}-01-01`,
        to: `${currentYear - 1}-12-31`,
        label: `Año ${currentYear - 1}`,
      }),
    },
    {
      re: /\b(este\s+mes)\b/gi,
      apply: () => ({
        from: `${currentYear}-${pad2(currentMonth)}-01`,
        to: `${currentYear}-${pad2(currentMonth)}-${pad2(lastDayOfMonth(currentYear, currentMonth))}`,
        label: "Este mes",
      }),
    },
    {
      re: /\b(mes\s+pasado|el\s+mes\s+pasado)\b/gi,
      apply: () => {
        const y = currentMonth === 1 ? currentYear - 1 : currentYear;
        const m = currentMonth === 1 ? 12 : currentMonth - 1;
        return {
          from: `${y}-${pad2(m)}-01`,
          to: `${y}-${pad2(m)}-${pad2(lastDayOfMonth(y, m))}`,
          label: "Mes pasado",
        };
      },
    },
    {
      re: /\b(esta\s+semana|[uú]ltima\s+semana)\b/gi,
      apply: () => ({
        from: formatUtcDate(new Date(now.getTime() - 7 * 86_400_000)),
        to: todayStr,
        label: "Última semana",
      }),
    },
    {
      re: /\bayer\b/gi,
      apply: () => {
        const y = formatUtcDate(new Date(now.getTime() - 86_400_000));
        return { from: y, to: y, label: "Ayer" };
      },
    },
    {
      re: /\bhoy\b/gi,
      apply: () => ({ from: todayStr, to: todayStr, label: "Hoy" }),
    },
  ];

  for (const rule of relativeRules) {
    if (result.dateFrom) break;
    if (rule.re.test(working)) {
      const range = rule.apply();
      result.dateFrom = range.from;
      result.dateTo = range.to;
      result.chips.push(range.label);
      working = working.replace(rule.re, " ");
    }
  }

  // 4. Mes + Año (ej. "julio 2023", "diciembre de 2022")
  if (!result.dateFrom) {
    const monthNames = Object.keys(MONTHS_ES).join("|");
    const monthYearRe = new RegExp(`\\b(${monthNames})(?:\\s+de)?\\s+(199\\d|20\\d{2})\\b`, "gi");
    working = working.replace(monthYearRe, (_m, monthRaw: string, yearRaw: string) => {
      if (result.dateFrom) return " ";
      const key = stripDiacritics(monthRaw.toLowerCase());
      const info = MONTHS_ES[key];
      const year = Number(yearRaw);
      if (!info) return _m;
      result.dateFrom = `${year}-${pad2(info.num)}-01`;
      result.dateTo = `${year}-${pad2(info.num)}-${pad2(lastDayOfMonth(year, info.num))}`;
      result.chips.push(`${info.label} ${year}`);
      return " ";
    });
  }

  // 5. Estación + Año (ej. "verano 2023", "otoño 2024")
  if (!result.dateFrom) {
    const seasonYearRe = /\b(primavera|verano|oto[nñ]o|invierno)(?:\s+de)?\s+(199\d|20\d{2})\b/gi;
    working = working.replace(seasonYearRe, (_m, seasonRaw: string, yearRaw: string) => {
      if (result.dateFrom) return " ";
      const key = stripDiacritics(seasonRaw.toLowerCase());
      const info = SEASONS_ES[key];
      const year = Number(yearRaw);
      if (!info) return _m;
      if (key === "invierno") {
        // Invierno del año: dic del año anterior a feb del año indicado
        result.dateFrom = `${year - 1}-12-01`;
        result.dateTo = `${year}-02-${pad2(lastDayOfMonth(year, 2))}`;
      } else {
        result.dateFrom = `${year}-${pad2(info.startMonth)}-01`;
        result.dateTo = `${year}-${pad2(info.endMonth)}-${pad2(lastDayOfMonth(year, info.endMonth))}`;
      }
      result.chips.push(`${info.label} ${year}`);
      return " ";
    });
  }

  // 6. Año aislado (ej. "playa 2023", "en 2024")
  if (!result.dateFrom) {
    const yearRe = /\b(?:en\s+)?(199\d|20\d{2})\b/gi;
    working = working.replace(yearRe, (_m, yearRaw: string) => {
      if (result.dateFrom) return _m;
      const year = Number(yearRaw);
      if (year >= 1990 && year <= 2099) {
        result.dateFrom = `${year}-01-01`;
        result.dateTo = `${year}-12-31`;
        result.chips.push(`Año ${year}`);
        return " ";
      }
      return _m;
    });
  }

  // 7. Tokens restantes: detectar tipo de medio y marca de cámara
  const tokens = working.split(/\s+/).filter(Boolean);
  const keptTokens: string[] = [];

  for (const token of tokens) {
    const clean = stripDiacritics(token.toLowerCase()).replace(
      /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu,
      "",
    );
    if (!clean) continue;

    if (!result.filter && FILTER_KEYWORDS[clean]) {
      const kw = FILTER_KEYWORDS[clean];
      result.filter = kw.filter;
      result.chips.push(kw.label);
      continue;
    }

    if (!result.camera && KNOWN_CAMERAS[clean]) {
      const brand = KNOWN_CAMERAS[clean];
      result.camera = brand;
      result.chips.push(`Cámara: ${brand}`);
      continue;
    }

    keptTokens.push(token);
  }

  // Limpiar preposiciones colgantes si se extrajeron filtros (ej. "de" en "videos de 2023")
  const danglingPreps = new Set(["de", "del", "en", "con", "por"]);
  if (result.chips.length > 0) {
    while (keptTokens.length > 0 && danglingPreps.has(keptTokens[0].toLowerCase())) {
      keptTokens.shift();
    }
    while (
      keptTokens.length > 0 &&
      danglingPreps.has(keptTokens[keptTokens.length - 1].toLowerCase())
    ) {
      keptTokens.pop();
    }
  }

  result.textQuery = keptTokens.join(" ").trim();
  return result;
}
