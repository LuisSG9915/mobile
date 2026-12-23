package expo.modules.faceengine

import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/** Cara en píxeles de la imagen analizada. `points`: ojos, nariz y comisuras (x, y por punto). */
class DetectedFace(
  val x: Float,
  val y: Float,
  val width: Float,
  val height: Float,
  val points: FloatArray,
  val score: Float,
)

/** Salidas de YuNet para un paso de rejilla. */
class YunetLevel(
  val stride: Int,
  val cls: FloatArray,
  val obj: FloatArray,
  val bbox: FloatArray,
  val kps: FloatArray,
)

/**
 * Cálculo puro (sin Android) equivalente a FaceDetectorYN y FaceRecognizerSF de OpenCV.
 */
object FaceMath {
  const val DETECT_SIZE = 640
  const val ALIGNED_SIZE = 112

  /** Posición de los cinco puntos en el recorte de 112x112 con el que se entrenó SFace. */
  private val TEMPLATE = floatArrayOf(
    38.2946f, 51.6963f, 73.5318f, 51.5014f, 56.0252f, 71.7366f, 41.5493f, 92.3655f, 70.7299f, 92.2041f,
  )

  /** `scale`: píxeles del lienzo de 640 por cada píxel de la imagen. */
  fun decode(
    levels: List<YunetLevel>,
    scale: Float,
    scoreThreshold: Float,
    iouThreshold: Float = 0.3f,
  ): List<DetectedFace> {
    val found = ArrayList<DetectedFace>()
    for (level in levels) {
      val cols = DETECT_SIZE / level.stride
      val s = level.stride / scale
      for (i in level.cls.indices) {
        val score = sqrt(level.cls[i].coerceIn(0f, 1f) * level.obj[i].coerceIn(0f, 1f))
        if (score < scoreThreshold) continue
        val row = i / cols
        val col = i % cols
        val w = exp(level.bbox[i * 4 + 2]) * s
        val h = exp(level.bbox[i * 4 + 3]) * s
        val points = FloatArray(10) { n ->
          (level.kps[i * 10 + n] + if (n % 2 == 0) col else row) * s
        }
        found += DetectedFace(
          (col + level.bbox[i * 4]) * s - w / 2,
          (row + level.bbox[i * 4 + 1]) * s - h / 2,
          w,
          h,
          points,
          score,
        )
      }
    }
    found.sortByDescending { it.score }
    val kept = ArrayList<DetectedFace>()
    for (face in found) if (kept.none { iou(it, face) > iouThreshold }) kept += face
    return kept
  }

  fun iou(a: DetectedFace, b: DetectedFace): Float {
    val w = max(0f, min(a.x + a.width, b.x + b.width) - max(a.x, b.x))
    val h = max(0f, min(a.y + a.height, b.y + b.height) - max(a.y, b.y))
    val inter = w * h
    return inter / (a.width * a.height + b.width * b.height - inter)
  }

  /**
   * Giro + escala + traslación (mínimos cuadrados) que lleva los puntos a la plantilla, como
   * matriz 3x3 por filas lista para android.graphics.Matrix.
   */
  fun alignment(points: FloatArray): FloatArray {
    var sx = 0f
    var sy = 0f
    var dx = 0f
    var dy = 0f
    for (i in 0 until 5) {
      sx += points[i * 2] / 5
      sy += points[i * 2 + 1] / 5
      dx += TEMPLATE[i * 2] / 5
      dy += TEMPLATE[i * 2 + 1] / 5
    }
    var norm = 0f
    var a = 0f
    var b = 0f
    for (i in 0 until 5) {
      val px = points[i * 2] - sx
      val py = points[i * 2 + 1] - sy
      val qx = TEMPLATE[i * 2] - dx
      val qy = TEMPLATE[i * 2 + 1] - dy
      norm += px * px + py * py
      a += px * qx + py * qy
      b += px * qy - py * qx
    }
    a /= norm
    b /= norm
    return floatArrayOf(a, -b, dx - a * sx + b * sy, b, a, dy - b * sx - a * sy, 0f, 0f, 1f)
  }

  fun normalize(v: FloatArray): FloatArray {
    var sum = 0f
    for (x in v) sum += x * x
    val norm = sqrt(sum)
    return if (norm > 0f) FloatArray(v.size) { v[it] / norm } else v
  }
}
