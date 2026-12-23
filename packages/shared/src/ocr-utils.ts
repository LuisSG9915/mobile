const MAX_OCR_CHARS = 4000;

const NO_TEXT_PATTERNS = [
  /^no\s+hay\s+texto/i,
  /^no\s+se\s+(?:detect[oó]|encontr[oó]|ve|observa)\s+texto/i,
  /^ning[uú]n\s+texto/i,
  /^sin\s+texto/i,
  /^no\s+(?:visible\s+)?text/i,
  /^there\s+is\s+no\s+text/i,
  /^vac[ií]o\.?$/i,
  /^empty\.?$/i,
  /^n\/a\.?$/i,
];

const DOCUMENT_CUES: RegExp[] = [
  /\biban\b/i,
  /\b[A-Z]{2}\d{2}[\s-]?[A-Z0-9]{4}[\s-]?[A-Z0-9]{4,}/,
  /\bclabe\b/i,
  /\bfactura\b/i,
  /\brecibo\b/i,
  /\bcomprobante\b/i,
  /\bsubtotal\b/i,
  /\biva\b/i,
  /\btotal\s*[:$]|\$\s*\d+[.,]\d{2}/i,
  /\bvuelo\b/i,
  /\bboarding\s+pass\b/i,
  /\bpase\s+de\s+abordar\b/i,
  /\bpuerta\s+\w+\b/i,
  /\basiento\s+\d+[A-Z]?\b/i,
  /\breserva(?:ci[oó]n)?\b/i,
  /\bboleto\b/i,
  /\bticket\b/i,
  /\b(?:rfc|nif|cif|curp|pasaporte)\b/i,
  /\bcuenta\s+bancaria\b/i,
  /\btransferencia\b/i,
];

/**
 * Limpia y normaliza el texto devuelto por el modelo multimodal.
 * Devuelve null si el modelo respondió que no hay texto legible.
 */
export function cleanOcrText(raw: string): string | null {
  const cleaned = raw
    .replace(/^```(?:\w+)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (cleaned.length < 2) return null;
  if (NO_TEXT_PATTERNS.some((re) => re.test(cleaned))) return null;

  return cleaned.slice(0, MAX_OCR_CHARS);
}

/**
 * Detecta si el texto extraído corresponde a un documento relevante
 * (recibo, factura, vuelo, IBAN, comprobante, etc.).
 */
export function looksLikeDocumentText(text: string): boolean {
  return DOCUMENT_CUES.some((re) => re.test(text));
}
