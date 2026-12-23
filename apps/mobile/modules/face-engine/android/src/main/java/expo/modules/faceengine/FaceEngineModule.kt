package expo.modules.faceengine

import android.util.Base64
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.withContext

class FaceEngineModule : Module() {
  private val lock = Any()
  // Hilo propio: las funciones asíncronas de Expo comparten uno y cada foto tarda décimas de segundo.
  private val dispatcher = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
  private var engine: FaceEngine? = null

  override fun definition() = ModuleDefinition {
    Name("FaceEngine")

    // Carpeta que Android nunca copia a Google ni a otro teléfono: las huellas faciales no salen de aquí.
    Function("databaseDirectory") {
      val context = appContext.reactContext ?: throw IllegalStateException("React context no disponible")
      File(context.noBackupFilesDir, "faces").apply { mkdirs() }.absolutePath
    }

    AsyncFunction("analyze") Coroutine { uri: String ->
      withContext(dispatcher) { analyze(uri) }
    }

    // Libera los modelos (~50 MB) al terminar una pasada.
    AsyncFunction("release") Coroutine { ->
      withContext(dispatcher) { release() }
    }

    OnDestroy {
      release()
      dispatcher.close()
    }
  }

  private fun analyze(uri: String): Map<String, Any> = synchronized(lock) {
    val context = appContext.reactContext ?: throw IllegalStateException("React context no disponible")
    val current = engine ?: FaceEngine(context.applicationContext).also { engine = it }
    val result = try {
      current.analyze(uri)
    } catch (e: OutOfMemoryError) {
      throw CodedException("ERR_FACE_MEMORY", "Memoria insuficiente para analizar la foto", e)
    } catch (e: FileNotFoundException) {
      throw CodedException("ERR_FACE_MISSING", "La foto ya no está en el teléfono", e)
    } catch (e: SecurityException) {
      throw CodedException("ERR_FACE_MISSING", "Sin acceso a la foto", e)
    } catch (e: IOException) {
      throw CodedException("ERR_FACE_UNSUPPORTED", "Formato de foto no compatible", e)
    }
    mapOf(
      "width" to result.width,
      "height" to result.height,
      "faces" to result.faces.map {
        mapOf(
          "x" to it.face.x / result.width,
          "y" to it.face.y / result.height,
          "width" to it.face.width / result.width,
          "height" to it.face.height / result.height,
          "score" to it.face.score,
          "vector" to encode(it.vector),
          "crop" to Base64.encodeToString(it.crop, Base64.NO_WRAP),
        )
      },
    )
  }

  private fun release() = synchronized(lock) {
    engine?.close()
    engine = null
  }

  private fun encode(vector: FloatArray): String {
    val bytes = ByteBuffer.allocate(vector.size * 4).order(ByteOrder.LITTLE_ENDIAN)
    for (v in vector) bytes.putFloat(v)
    return Base64.encodeToString(bytes.array(), Base64.NO_WRAP)
  }
}
