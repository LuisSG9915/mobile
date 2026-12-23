package expo.modules.faceengine

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtLoggingLevel
import ai.onnxruntime.OrtSession
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageDecoder
import android.graphics.Matrix
import android.graphics.Paint
import android.net.Uri
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.exifinterface.media.ExifInterface
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.nio.FloatBuffer
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** `crop`: recorte JPEG pequeño para el avatar; viaja y se guarda junto a la huella, nunca como archivo. */
class AnalyzedFace(val face: DetectedFace, val vector: FloatArray, val crop: ByteArray)

/** Caras de una foto con las dimensiones de la imagen ya girada según EXIF. */
class Analysis(val width: Int, val height: Int, val faces: List<AnalyzedFace>)

/** Detecta caras (YuNet) y calcula su huella (SFace). Todo ocurre en el teléfono. */
class FaceEngine(private val context: Context) : AutoCloseable {
  private val env = OrtEnvironment.getEnvironment()
  private val detector = open("faces/face_detection_yunet_2023mar.onnx")
  private val recognizer = try {
    open("faces/face_recognition_sface_2021dec_int8.onnx")
  } catch (e: Throwable) {
    detector.close()
    throw e
  }
  private val paint = Paint(Paint.FILTER_BITMAP_FLAG)

  private fun open(asset: String): OrtSession {
    val bytes = context.assets.open(asset).use { it.readBytes() }
    return OrtSession.SessionOptions().use { options ->
      // Dos hilos: deja libres los demás para la interfaz y la subida.
      options.setIntraOpNumThreads(2)
      options.setSessionLogLevel(OrtLoggingLevel.ORT_LOGGING_LEVEL_ERROR)
      env.createSession(bytes, options)
    }
  }

  fun analyze(uri: String): Analysis {
    val bitmap = decode(uri)
    try {
      val found = detect(bitmap).filter {
        it.score >= MIN_SCORE && min(it.width, it.height) >= MIN_FACE_PX
      }
      return Analysis(
        bitmap.width,
        bitmap.height,
        found.take(MAX_FACES).map { AnalyzedFace(it, embed(bitmap, it), crop(bitmap, it)) },
      )
    } finally {
      bitmap.recycle()
    }
  }

  /** MediaLibrary entrega la ruta sin codificar: con `#`, `?` o `%` en el nombre, Uri.parse la corta. */
  private fun parse(uri: String): Uri {
    val file = File(uri.removePrefix("file://"))
    return if (uri.startsWith("file://") && file.exists()) Uri.fromFile(file) else Uri.parse(uri)
  }

  private fun openStream(uri: String): InputStream {
    return context.contentResolver.openInputStream(parse(uri))
      ?: throw FileNotFoundException("No se pudo abrir la foto")
  }

  private fun decode(uri: String): Bitmap =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) decodeModern(uri) else decodeLegacy(uri)

  /** ImageDecoder ya gira la foto según su orientación, también en HEIC. */
  @RequiresApi(Build.VERSION_CODES.P)
  private fun decodeModern(uri: String): Bitmap {
    val source = ImageDecoder.createSource(context.contentResolver, parse(uri))
    return ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
      decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
      val scale = WORK_SIZE.toFloat() / max(info.size.width, info.size.height)
      if (scale < 1f) {
        decoder.setTargetSize(
          max(1, (info.size.width * scale).roundToInt()),
          max(1, (info.size.height * scale).roundToInt()),
        )
      }
    }
  }

  private fun decodeLegacy(uri: String): Bitmap {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    openStream(uri).use { BitmapFactory.decodeStream(it, null, bounds) }
    val longest = max(bounds.outWidth, bounds.outHeight)
    if (longest <= 0) throw IOException("Formato de foto no compatible")
    val options = BitmapFactory.Options().apply {
      inSampleSize = 1
      while (longest / (inSampleSize * 2) >= WORK_SIZE) inSampleSize *= 2
    }
    val raw = openStream(uri).use { BitmapFactory.decodeStream(it, null, options) }
      ?: throw IOException("Formato de foto no compatible")
    val exif = try {
      openStream(uri).use { ExifInterface(it) }
    } catch (_: IOException) {
      null
    }
    val matrix = Matrix()
    val scale = WORK_SIZE.toFloat() / max(raw.width, raw.height)
    if (scale < 1f) matrix.postScale(scale, scale)
    if (exif != null) {
      if (exif.isFlipped) matrix.postScale(-1f, 1f)
      matrix.postRotate(exif.rotationDegrees.toFloat())
    }
    if (matrix.isIdentity) return raw
    val upright = Bitmap.createBitmap(raw, 0, 0, raw.width, raw.height, matrix, true)
    if (upright !== raw) raw.recycle()
    return upright
  }

  private fun detect(bitmap: Bitmap): List<DetectedFace> {
    val size = FaceMath.DETECT_SIZE
    val scale = size.toFloat() / max(bitmap.width, bitmap.height)
    val input = render(bitmap, size, Matrix().apply { setScale(scale, scale) }, rgb = false)
    return input.use { tensor ->
      detector.run(mapOf("input" to tensor)).use { out ->
        fun floats(name: String): FloatArray {
          val buffer = (out.get(name).get() as OnnxTensor).floatBuffer
          return FloatArray(buffer.remaining()).also { buffer.get(it) }
        }
        val levels = intArrayOf(8, 16, 32).map {
          YunetLevel(it, floats("cls_$it"), floats("obj_$it"), floats("bbox_$it"), floats("kps_$it"))
        }
        FaceMath.decode(levels, scale, MIN_SCORE)
      }
    }
  }

  private fun embed(bitmap: Bitmap, face: DetectedFace): FloatArray {
    val matrix = Matrix().apply { setValues(FaceMath.alignment(face.points)) }
    return render(bitmap, FaceMath.ALIGNED_SIZE, matrix, rgb = true).use { tensor ->
      recognizer.run(mapOf("data" to tensor)).use { out ->
        val buffer = (out.get(0) as OnnxTensor).floatBuffer
        FaceMath.normalize(FloatArray(buffer.remaining()).also { buffer.get(it) })
      }
    }
  }

  private fun crop(bitmap: Bitmap, face: DetectedFace): ByteArray {
    // Cuadrado con aire alrededor de la cara, sin salirse de la foto.
    val side = min(max(face.width, face.height) * 1.5f, min(bitmap.width, bitmap.height).toFloat())
    val left = (face.x + face.width / 2 - side / 2).coerceIn(0f, bitmap.width - side)
    val top = (face.y + face.height / 2 - side / 2).coerceIn(0f, bitmap.height - side)
    val scale = CROP_SIZE / side
    val out = Bitmap.createBitmap(CROP_SIZE, CROP_SIZE, Bitmap.Config.ARGB_8888)
    try {
      val matrix = Matrix().apply {
        setTranslate(-left, -top)
        postScale(scale, scale)
      }
      Canvas(out).drawBitmap(bitmap, matrix, paint)
      return ByteArrayOutputStream().also { out.compress(Bitmap.CompressFormat.JPEG, 80, it) }.toByteArray()
    } finally {
      out.recycle()
    }
  }

  /** Dibuja la foto transformada en un cuadrado y la pasa a planos de 0..255 (YuNet: BGR; SFace: RGB). */
  private fun render(bitmap: Bitmap, size: Int, matrix: Matrix, rgb: Boolean): OnnxTensor {
    val canvasBitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val pixels = IntArray(size * size)
    try {
      Canvas(canvasBitmap).apply {
        drawColor(Color.BLACK)
        drawBitmap(bitmap, matrix, paint)
      }
      canvasBitmap.getPixels(pixels, 0, size, 0, 0, size, size)
    } finally {
      canvasBitmap.recycle()
    }
    val plane = size * size
    val data = FloatArray(plane * 3)
    val red = if (rgb) 0 else plane * 2
    val blue = if (rgb) plane * 2 else 0
    for (i in pixels.indices) {
      val p = pixels[i]
      data[red + i] = ((p shr 16) and 0xff).toFloat()
      data[plane + i] = ((p shr 8) and 0xff).toFloat()
      data[blue + i] = (p and 0xff).toFloat()
    }
    val shape = longArrayOf(1, 3, size.toLong(), size.toLong())
    return OnnxTensor.createTensor(env, FloatBuffer.wrap(data), shape)
  }

  override fun close() {
    detector.close()
    recognizer.close()
  }

  private companion object {
    /** Lado mayor con el que se trabaja: suficiente detalle para comparar caras pequeñas. */
    const val WORK_SIZE = 1600
    const val MIN_SCORE = 0.8f
    /** Por debajo de esto la huella deja de ser fiable y mezclaría personas. */
    const val MIN_FACE_PX = 48f
    const val MAX_FACES = 30
    const val CROP_SIZE = 192
  }
}
