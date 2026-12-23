import { cleanOcrText, looksLikeDocumentText } from "@photos/shared";
import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "../db/client";
import { media } from "../db/schema";
import type { Bindings } from "../env";

export { cleanOcrText, looksLikeDocumentText };

function extractResponseText(res: Record<string, unknown> | null): string {
  if (!res) return "";
  const resultObj =
    typeof res.result === "object" && res.result !== null
      ? (res.result as Record<string, unknown>)
      : null;

  if (typeof res.response === "string") return res.response;
  if (typeof res.description === "string") return res.description;
  if (typeof resultObj?.response === "string") return resultObj.response;
  if (typeof resultObj?.description === "string") return resultObj.description;
  return "";
}

/**
 * Extrae el texto visible de una imagen almacenada en R2 usando Cloudflare Workers AI.
 * Lee directamente del binding R2 (el cliente nunca envía binarios al Worker).
 */
export async function extractImageOcr(env: Bindings, r2Key: string): Promise<string | null> {
  if (!env.AI) return null;

  const obj = await env.BUCKET.get(r2Key);
  if (!obj) return null;

  const buffer = await obj.arrayBuffer();
  const image = [...new Uint8Array(buffer)];

  const prompt =
    "Transcribe fielmente todo el texto visible en esta imagen (recibos, facturas, boletos de vuelo, códigos IBAN, importes, fechas, nombres, direcciones, capturas de pantalla). Devuelve únicamente el texto transcrito, sin explicaciones ni markdown. Si no hay texto legible, responde exactamente: SIN TEXTO.";

  // Intento 1: Llama 3.2 Vision (mejor precisión en OCR denso y códigos alfanuméricos)
  try {
    const res = (await env.AI.run("@cf/meta/llama-3.2-11b-vision-instruct", {
      image,
      prompt,
      max_tokens: 512,
    }).catch((err) => {
      console.warn("workers_ai_ocr_llama_failed_attempting_fallback", err);
      return null;
    })) as Record<string, unknown> | null;

    const text = extractResponseText(res);
    if (text) {
      return cleanOcrText(text);
    }
  } catch (err) {
    console.warn("workers_ai_ocr_llama_failed_attempting_fallback", err);
  }

  // Intento 2 (Fallback): LLaVA 1.5
  try {
    const res = (await env.AI.run("@cf/llava-hf/llava-1.5-7b-hf", {
      image,
      prompt,
      max_tokens: 400,
    }).catch((err) => {
      console.warn("workers_ai_ocr_llava_fallback_failed", err);
      return null;
    })) as Record<string, unknown> | null;

    const text = extractResponseText(res);
    if (text) {
      return cleanOcrText(text);
    }
  } catch (err) {
    console.warn("workers_ai_ocr_llava_fallback_failed", err);
  }

  return null;
}

/**
 * Ejecuta OCR sobre un elemento 'ready' del usuario, persiste `ocr_text` y
 * `ocr_processed_at` en D1 (lo que dispara el trigger FTS5) y marca `is_document`
 * si detecta indicios claros de recibo/vuelo/IBAN/factura.
 */
export async function ocrMediaItem(
  env: Bindings,
  mediaId: string,
  userId: string,
): Promise<{ ocrText: string | null; ocrProcessedAt: number; isDocument: boolean } | null> {
  const db = getDb(env.DB);
  const row = await db
    .select({
      id: media.id,
      r2KeyPreview: media.r2KeyPreview,
      r2KeyThumb: media.r2KeyThumb,
      isDocument: media.isDocument,
      status: media.status,
      deletedAt: media.deletedAt,
    })
    .from(media)
    .where(and(eq(media.id, mediaId), eq(media.userId, userId), isNull(media.deletedAt)))
    .get();

  if (row?.status !== "ready") {
    return null;
  }

  // Preferimos la preview (mayor resolución para texto fino); si no existe, miniatura.
  const r2Key = row.r2KeyPreview ?? row.r2KeyThumb;
  const ocrText = await extractImageOcr(env, r2Key);
  const now = Date.now();
  const isDocument = Boolean(row.isDocument) || (ocrText ? looksLikeDocumentText(ocrText) : false);

  await db
    .update(media)
    .set({
      ocrText,
      ocrProcessedAt: now,
      isDocument,
      updatedAt: now,
    })
    .where(eq(media.id, row.id));

  return { ocrText, ocrProcessedAt: now, isDocument };
}
