package expo.modules.uploadforeground

import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.PowerManager
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.WorkerParameters
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import java.util.concurrent.ConcurrentHashMap
import kotlin.coroutines.resume
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Ejecuta una ventana de respaldo sin Activity. WorkManager vuelve a lanzarlo aunque el sistema haya
 * matado el proceso; la cola SQLite (con su journal de partes) dice por dónde seguir.
 *
 * Usa una tarea headless de React Native y no solo el arranque del host: sin tarea activa, RN deja
 * los temporizadores de JS en pausa y los watchdogs de subida no correrían.
 */
class BackupWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {

  override suspend fun doWork(): Result {
    // Desde Android 12 un worker no puede pasar a primer plano, salvo con la batería sin restringir.
    val foreground = canGoForeground() && runCatching { setForeground(getForegroundInfo()) }.isSuccess
    val windowMs = if (foreground) FOREGROUND_WINDOW_MS else BACKGROUND_WINDOW_MS

    val runId = "$id-$runAttemptCount"
    val finished = CompletableDeferred<String>()
    pending[runId] = finished
    var taskId = -1
    var reactContext: ReactContext? = null
    return try {
      val outcome = withTimeoutOrNull(windowMs + GRACE_MS) {
        val context = awaitReactContext()
        reactContext = context
        withContext(Dispatchers.Main) {
          val data = Arguments.createMap().apply {
            putString("runId", runId)
            putDouble("windowMs", windowMs.toDouble())
            putBoolean("scan", inputData.getBoolean(KEY_SCAN, false))
          }
          taskId = HeadlessJsTaskContext.getInstance(context)
            .startTask(HeadlessJsTaskConfig(TASK_NAME, data, 0, true))
        }
        finished.await()
      }
      Log.i(TAG, "ventana terminada: ${outcome ?: "sin respuesta"} (primer plano=$foreground)")
      if (outcome == null) requestStop()
      when (outcome) {
        "more" -> BackupScheduler.enqueueNext(applicationContext, 0)
        "busy", "waiting" -> BackupScheduler.enqueueNext(applicationContext, RETRY_DELAY_MS)
        null -> BackupScheduler.enqueueNext(applicationContext, RETRY_DELAY_MS)
        // "drained" y "blocked" esperan a una foto nueva, a la app o a la revisión periódica.
      }
      Result.success()
    } catch (e: CancellationException) {
      // El sistema reclama la ventana: que JS suelte el item en curso sin gastar un intento.
      requestStop()
      throw e
    } catch (e: Exception) {
      Log.w(TAG, "ventana fallida", e)
      Result.retry()
    } finally {
      pending.remove(runId)
      val context = reactContext
      if (context != null && taskId >= 0) {
        withContext(NonCancellable + Dispatchers.Main) {
          HeadlessJsTaskContext.getInstance(context).finishTask(taskId)
        }
      }
    }
  }

  override suspend fun getForegroundInfo(): ForegroundInfo {
    val notification = UploadForegroundService.workerNotification(applicationContext)
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ForegroundInfo(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    } else {
      ForegroundInfo(NOTIFICATION_ID, notification)
    }
  }

  private fun canGoForeground(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true
    // En Android 15+ el cupo diario de `dataSync` se comparte con la app visible: no gastarlo aquí.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) return false
    val power = applicationContext.getSystemService(Context.POWER_SERVICE) as PowerManager
    return power.isIgnoringBatteryOptimizations(applicationContext.packageName)
  }

  private suspend fun awaitReactContext(): ReactContext = withContext(Dispatchers.Main) {
    val host = (applicationContext as ReactApplication).reactHost
      ?: throw IllegalStateException("La aplicación no tiene ReactHost")
    host.currentReactContext ?: suspendCancellableCoroutine { continuation ->
      val listener = object : ReactInstanceEventListener {
        override fun onReactContextInitialized(context: ReactContext) {
          host.removeReactInstanceEventListener(this)
          if (continuation.isActive) continuation.resume(context)
        }
      }
      host.addReactInstanceEventListener(listener)
      continuation.invokeOnCancellation { host.removeReactInstanceEventListener(listener) }
      host.start()
    }
  }

  private fun requestStop() {
    UploadForegroundService.onServiceEvent?.invoke("stop_requested")
  }

  companion object {
    private const val TAG = "PhotosBackup"
    const val TASK_NAME = "PhotosBackup"
    const val KEY_SCAN = "scan"
    private const val NOTIFICATION_ID = 4202

    /** JobScheduler corta a los 10 min; el margen cubre el arranque de React Native. */
    private const val BACKGROUND_WINDOW_MS = 7 * 60_000L
    private const val FOREGROUND_WINDOW_MS = 30 * 60_000L
    private const val GRACE_MS = 90_000L
    private const val RETRY_DELAY_MS = 15 * 60_000L

    private val pending = ConcurrentHashMap<String, CompletableDeferred<String>>()

    /** Lo llama JS al terminar la ventana. */
    fun finish(runId: String, outcome: String): Boolean = pending[runId]?.complete(outcome) ?: false
  }
}
