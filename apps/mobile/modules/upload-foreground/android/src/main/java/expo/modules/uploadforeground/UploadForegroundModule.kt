package expo.modules.uploadforeground

import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import androidx.core.content.ContextCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.security.MessageDigest

class UploadForegroundModule : Module() {
  private var started = false

  @Suppress("DEPRECATION")
  private fun readMediaRow(
    context: Context,
    uri: Uri,
    mediaType: String,
  ): Map<String, Any?>? {
    val isVideo = mediaType == "video"
    val descCol = if (isVideo) {
      MediaStore.Video.VideoColumns.DESCRIPTION
    } else {
      MediaStore.Images.ImageColumns.DESCRIPTION
    }
    val dateTakenCol = if (isVideo) {
      MediaStore.Video.VideoColumns.DATE_TAKEN
    } else {
      MediaStore.Images.ImageColumns.DATE_TAKEN
    }

    val projection = mutableListOf(
      MediaStore.MediaColumns._ID,
      MediaStore.MediaColumns.DATA,
      MediaStore.MediaColumns.DISPLAY_NAME,
      dateTakenCol,
      MediaStore.MediaColumns.SIZE,
      descCol,
    )
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      projection.add(MediaStore.MediaColumns.RELATIVE_PATH)
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      projection.add(MediaStore.MediaColumns.IS_FAVORITE)
    }

    return context.contentResolver.query(uri, projection.toTypedArray(), null, null, null)?.use { c ->
      if (!c.moveToFirst()) return@use null

      fun strOrNull(col: String): String? {
        val idx = c.getColumnIndex(col)
        return if (idx >= 0 && !c.isNull(idx)) c.getString(idx) else null
      }

      fun longOrNull(col: String): Long? {
        val idx = c.getColumnIndex(col)
        return if (idx >= 0 && !c.isNull(idx)) c.getLong(idx) else null
      }

      val id = longOrNull(MediaStore.MediaColumns._ID)?.toString()
        ?: ContentUris.parseId(uri).toString()
      val isFav: Boolean? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        longOrNull(MediaStore.MediaColumns.IS_FAVORITE)?.let { it != 0L }
      } else {
        null
      }

      mapOf(
        "id" to id,
        "contentUri" to uri.toString(),
        "data" to strOrNull(MediaStore.MediaColumns.DATA),
        "displayName" to strOrNull(MediaStore.MediaColumns.DISPLAY_NAME),
        "relativePath" to if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          strOrNull(MediaStore.MediaColumns.RELATIVE_PATH)
        } else {
          null
        },
        "dateTaken" to longOrNull(dateTakenCol)?.toDouble(),
        "size" to longOrNull(MediaStore.MediaColumns.SIZE)?.toDouble(),
        "isFavorite" to isFav,
        "description" to strOrNull(descCol),
      )
    }
  }

  override fun definition() = ModuleDefinition {
    Name("UploadForeground")

    Events("onForegroundAction", "onTimeout")

    OnCreate {
      UploadForegroundService.onServiceEvent = { action ->
        sendEvent("onForegroundAction", mapOf("action" to action))
        if (action == "timeout_reached") {
          started = false
          sendEvent("onTimeout", emptyMap<String, Any>())
        }
        if (action == "pause_requested") {
          started = false
        }
      }
    }

    OnDestroy {
      UploadForegroundService.onServiceEvent = null
    }

    AsyncFunction("start") { title: String, body: String ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      // Android 12+ prohíbe iniciar un FGS `dataSync` desde segundo plano y
      // Android 15+ lanza ForegroundServiceStartNotAllowedException tras BOOT_COMPLETED.
      // Sin Activity visible (p. ej. worker headless de WorkManager), no invocar
      // startForegroundService para evitar ForegroundServiceDidNotStartInTimeException.
      if (appContext.currentActivity == null) return@AsyncFunction false
      val intent = Intent(context, UploadForegroundService::class.java).apply {
        action = UploadForegroundService.ACTION_START
        putExtra(UploadForegroundService.EXTRA_TITLE, title)
        putExtra(UploadForegroundService.EXTRA_BODY, body)
      }
      started = true
      runCatching {
        ContextCompat.startForegroundService(context, intent)
        true
      }.getOrDefault(false).also { if (!it) started = false }
    }

    AsyncFunction("update") { title: String, body: String, progress: Int?, total: Int? ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      val intent = Intent(context, UploadForegroundService::class.java).apply {
        action = UploadForegroundService.ACTION_UPDATE
        putExtra(UploadForegroundService.EXTRA_TITLE, title)
        putExtra(UploadForegroundService.EXTRA_BODY, body)
        putExtra(UploadForegroundService.EXTRA_PROGRESS, progress ?: -1)
        putExtra(UploadForegroundService.EXTRA_TOTAL, total ?: -1)
      }
      runCatching {
        context.startService(intent)
        true
      }.getOrDefault(false)
    }

    AsyncFunction("stop") {
      val context = appContext.reactContext ?: return@AsyncFunction false
      started = false
      val intent = Intent(context, UploadForegroundService::class.java).apply {
        action = UploadForegroundService.ACTION_STOP
      }
      runCatching {
        context.stopService(intent)
        true
      }.getOrDefault(false)
    }

    // Respaldo sin Activity (WorkManager). Ver BackupWorker.
    AsyncFunction("scheduleBackup") { wifiOnly: Boolean ->
      val context = appContext.reactContext ?: return@AsyncFunction false
      BackupScheduler.schedule(context.applicationContext, wifiOnly)
      true
    }

    AsyncFunction("cancelBackup") {
      val context = appContext.reactContext ?: return@AsyncFunction false
      BackupScheduler.cancel(context.applicationContext)
      true
    }

    AsyncFunction("finishBackup") { runId: String, outcome: String ->
      BackupWorker.finish(runId, outcome)
    }

    AsyncFunction("isRunning") {
      started
    }

    // Inserta un original restaurado directamente en MediaStore (como fila propia de esta app)
    // fijando carpeta (RELATIVE_PATH), fecha de captura, favorito (API >= 30) y descripción.
    AsyncFunction("saveRestoredMedia") {
      fileUri: String,
      displayName: String,
      mimeType: String?,
      mediaType: String,
      relativePath: String,
      dateTakenMs: Double,
      isFavorite: Boolean,
      description: String?,
      ->
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        throw IllegalStateException("UNSUPPORTED")
      }
      val context = appContext.reactContext
        ?: throw IllegalStateException("React context no disponible")
      val resolver = context.contentResolver
      val isVideo = mediaType == "video"
      val collection = if (isVideo) {
        MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
      } else {
        MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
      }
      val descCol = if (isVideo) {
        MediaStore.Video.VideoColumns.DESCRIPTION
      } else {
        MediaStore.Images.ImageColumns.DESCRIPTION
      }
      val millis = dateTakenMs.toLong()

      val values = ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
        if (mimeType != null) {
          put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
        }
        put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
        put(MediaStore.MediaColumns.IS_PENDING, 1)
        put(MediaStore.MediaColumns.DATE_TAKEN, millis)
        if (description != null) {
          put(descCol, description)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
          put(MediaStore.MediaColumns.IS_FAVORITE, if (isFavorite) 1 else 0)
        }
      }

      val uri = resolver.insert(collection, values)
        ?: throw IllegalStateException("MediaStore no pudo crear la fila")

      try {
        val srcFile = File(fileUri.removePrefix("file://"))
        resolver.openOutputStream(uri, "w").use { out ->
          if (out == null) throw IllegalStateException("No se pudo abrir salida para $uri")
          FileInputStream(srcFile).use { input ->
            input.copyTo(out, 64 * 1024)
          }
        }

        val finalizeValues = ContentValues().apply {
          put(MediaStore.MediaColumns.IS_PENDING, 0)
          put(MediaStore.MediaColumns.DATE_TAKEN, millis)
          if (description != null) {
            put(descCol, description)
          }
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            put(MediaStore.MediaColumns.IS_FAVORITE, if (isFavorite) 1 else 0)
          }
        }
        resolver.update(uri, finalizeValues, null, null)

        // El escáner al quitar IS_PENDING puede sobrescribir DATE_TAKEN en archivos sin EXIF.
        try {
          val dateOnly = ContentValues().apply {
            put(MediaStore.MediaColumns.DATE_TAKEN, millis)
          }
          resolver.update(uri, dateOnly, null, null)
        } catch (_: Throwable) {
          // Ignorar si el proveedor rechaza el segundo update.
        }
      } catch (e: Throwable) {
        runCatching { resolver.delete(uri, null, null) }
        throw e
      }

      readMediaRow(context, uri, mediaType)
        ?: throw IllegalStateException("No se pudo leer la fila creada en MediaStore")
    }

    AsyncFunction("inspectMedia") { assetId: String, mediaType: String ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("React context no disponible")
      val numericId = assetId.toLongOrNull() ?: return@AsyncFunction null
      val base = if (mediaType == "video") {
        MediaStore.Video.Media.EXTERNAL_CONTENT_URI
      } else {
        MediaStore.Images.Media.EXTERNAL_CONTENT_URI
      }
      val uri = ContentUris.withAppendedId(base, numericId)
      readMediaRow(context, uri, mediaType)
    }

    AsyncFunction("sha256File") { fileUri: String ->
      val context = appContext.reactContext
        ?: throw IllegalStateException("React context no disponible")

      val inputStream: InputStream = when {
        fileUri.startsWith("content://") -> {
          context.contentResolver.openInputStream(Uri.parse(fileUri))
            ?: throw IllegalArgumentException("No se pudo abrir content URI: $fileUri")
        }
        else -> {
          val cleanPath = fileUri.removePrefix("file://")
          FileInputStream(File(cleanPath))
        }
      }

      val digest = MessageDigest.getInstance("SHA-256")
      val buffer = ByteArray(64 * 1024)

      BufferedInputStream(inputStream, buffer.size).use { bis ->
        var bytesRead = bis.read(buffer)
        while (bytesRead != -1) {
          digest.update(buffer, 0, bytesRead)
          bytesRead = bis.read(buffer)
        }
      }

      digest.digest().joinToString("") { "%02x".format(it) }
    }
  }
}