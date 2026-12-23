package expo.modules.uploadforeground

import android.content.Context
import android.provider.MediaStore
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import java.util.concurrent.TimeUnit

/** Programa el respaldo sin Activity. Nunca toca la cola SQLite: eso es solo de JS. */
object BackupScheduler {
  private const val DRAIN = "photos-backup-drain"
  private const val PERIODIC = "photos-backup-periodic"
  private const val MEDIA = "photos-backup-media"
  private const val PREFS = "photos_backup_scheduler"
  private const val PREF_WIFI_ONLY = "wifi_only"
  private const val PREF_ENABLED = "enabled"

  /**
   * Red de seguridad mientras la app está viva: si el sistema mata el proceso, la ventana diferida
   * retoma la cola. También arma el aviso de fotos nuevas y la revisión periódica.
   */
  fun schedule(context: Context, wifiOnly: Boolean) {
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val networkChanged = prefs.getBoolean(PREF_WIFI_ONLY, false) != wifiOnly
    prefs.edit().putBoolean(PREF_WIFI_ONLY, wifiOnly).putBoolean(PREF_ENABLED, true).apply()

    enqueueDrain(
      context,
      SAFETY_DELAY_MS,
      if (networkChanged) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP,
      scan = false,
    )
    WorkManager.getInstance(context).enqueueUniquePeriodicWork(
      PERIODIC,
      if (networkChanged) ExistingPeriodicWorkPolicy.UPDATE else ExistingPeriodicWorkPolicy.KEEP,
      PeriodicWorkRequestBuilder<BackupWorker>(PERIODIC_HOURS, TimeUnit.HOURS)
        .setConstraints(networkConstraints(context))
        .setInputData(workDataOf(BackupWorker.KEY_SCAN to true))
        .setInitialDelay(PERIODIC_HOURS, TimeUnit.HOURS)
        .build(),
    )
    armMediaTrigger(context, ExistingWorkPolicy.KEEP)
  }

  fun cancel(context: Context) {
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
      .putBoolean(PREF_ENABLED, false).apply()
    val manager = WorkManager.getInstance(context)
    for (name in listOf(DRAIN, PERIODIC, MEDIA)) manager.cancelUniqueWork(name)
  }

  /** Siguiente ventana, encadenada a la que está terminando. */
  fun enqueueNext(context: Context, delayMs: Long) {
    if (isEnabled(context)) {
      enqueueDrain(context, delayMs, ExistingWorkPolicy.APPEND_OR_REPLACE, scan = false)
    }
  }

  fun enqueueAfterNewMedia(context: Context) {
    if (!isEnabled(context)) return
    enqueueDrain(context, 0, ExistingWorkPolicy.APPEND_OR_REPLACE, scan = true)
    // El disparador por contenido es de un solo uso: hay que volver a armarlo.
    armMediaTrigger(context, ExistingWorkPolicy.APPEND_OR_REPLACE)
  }

  private fun enqueueDrain(
    context: Context,
    delayMs: Long,
    policy: ExistingWorkPolicy,
    scan: Boolean,
  ) {
    WorkManager.getInstance(context).enqueueUniqueWork(
      DRAIN,
      policy,
      OneTimeWorkRequestBuilder<BackupWorker>()
        .setConstraints(networkConstraints(context))
        .setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
        .setInputData(workDataOf(BackupWorker.KEY_SCAN to scan))
        .build(),
    )
  }

  private fun armMediaTrigger(context: Context, policy: ExistingWorkPolicy) {
    val constraints = Constraints.Builder()
      .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
      .addContentUriTrigger(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true)
      // Agrupa una ráfaga de fotos en una sola ventana.
      .setTriggerContentUpdateDelay(30, TimeUnit.SECONDS)
      .setTriggerContentMaxDelay(5, TimeUnit.MINUTES)
      .build()
    WorkManager.getInstance(context).enqueueUniqueWork(
      MEDIA,
      policy,
      OneTimeWorkRequestBuilder<MediaTriggerWorker>().setConstraints(constraints).build(),
    )
  }

  private fun isEnabled(context: Context): Boolean =
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(PREF_ENABLED, false)

  private fun networkConstraints(context: Context): Constraints {
    val wifiOnly = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
      .getBoolean(PREF_WIFI_ONLY, false)
    return Constraints.Builder()
      .setRequiredNetworkType(if (wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
      .build()
  }

  private const val SAFETY_DELAY_MS = 10 * 60_000L
  private const val PERIODIC_HOURS = 6L
}

/** Se dispara al aparecer una foto o un video; el trabajo real espera a que haya red. */
class MediaTriggerWorker(context: Context, params: WorkerParameters) :
  CoroutineWorker(context, params) {
  override suspend fun doWork(): Result {
    BackupScheduler.enqueueAfterNewMedia(applicationContext)
    return Result.success()
  }
}
