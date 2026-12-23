package expo.modules.faceengine

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.DataInputStream
import java.io.File
import kotlin.math.ln

class FaceMathTest {
  private fun empty(stride: Int): YunetLevel {
    val n = (640 / stride) * (640 / stride)
    return YunetLevel(stride, FloatArray(n), FloatArray(n), FloatArray(n * 4), FloatArray(n * 10))
  }

  private fun put(level: YunetLevel, row: Int, col: Int, score: Float, size: Float) {
    val i = row * (640 / level.stride) + col
    level.cls[i] = score
    level.obj[i] = score
    level.bbox[i * 4 + 2] = ln(size / level.stride)
    level.bbox[i * 4 + 3] = ln(size / level.stride)
  }

  @Test
  fun `devuelve la caja en pixeles de la foto original`() {
    val level = empty(16)
    put(level, row = 10, col = 20, score = 0.9f, size = 64f)
    val face = FaceMath.decode(listOf(level), scale = 0.5f, scoreThreshold = 0.8f).single()
    assertEquals(576f, face.x, 0.01f)
    assertEquals(256f, face.y, 0.01f)
    assertEquals(128f, face.width, 0.01f)
    assertEquals(640f, face.points[0], 0.01f)
    assertEquals(320f, face.points[1], 0.01f)
  }

  @Test
  fun `una cara detectada en dos rejillas cuenta una vez y gana la mas segura`() {
    val a = empty(8)
    val b = empty(16)
    put(a, 20, 40, 0.85f, 64f)
    put(b, 10, 20, 0.95f, 64f)
    put(b, 30, 30, 0.9f, 64f)
    val faces = FaceMath.decode(listOf(a, b), 1f, 0.8f)
    assertEquals(2, faces.size)
    assertEquals(0.95f, faces[0].score, 0.001f)
  }

  @Test
  fun `la alineacion deshace giro y escala`() {
    // La plantilla girada 90 grados y ampliada al doble debe volver a la plantilla.
    val t = floatArrayOf(38.2946f, 51.6963f, 73.5318f, 51.5014f, 56.0252f, 71.7366f, 41.5493f, 92.3655f, 70.7299f, 92.2041f)
    val moved = FloatArray(10) { if (it % 2 == 0) -2 * t[it + 1] + 300 else 2 * t[it - 1] + 7 }
    val m = FaceMath.alignment(moved)
    for (i in 0 until 5) {
      val x = moved[i * 2]
      val y = moved[i * 2 + 1]
      assertEquals(t[i * 2], m[0] * x + m[1] * y + m[2], 0.01f)
      assertEquals(t[i * 2 + 1], m[3] * x + m[4] * y + m[5], 0.01f)
    }
  }

  @Test
  fun `coincide con la salida real de YuNet`() {
    // Volcado grande que no se versiona: solo se comprueba si existe.
    val dir = System.getenv("FACE_FIXTURES")
    assumeTrue(dir != null)
    val input = DataInputStream(File(dir, "astro.bin").inputStream().buffered())
    fun read(n: Int) = FloatArray(n) { input.readFloat() }
    val strides = intArrayOf(8, 16, 32)
    val cells = strides.map { (640 / it) * (640 / it) }
    val cls = cells.map { read(it) }
    val obj = cells.map { read(it) }
    val bbox = cells.map { read(it * 4) }
    val kps = cells.map { read(it * 10) }
    val levels = strides.indices.map { YunetLevel(strides[it], cls[it], obj[it], bbox[it], kps[it]) }
    val face = FaceMath.decode(levels, 640f / 512f, 0.8f).single()
    val expected = File(dir, "astro_box.txt").readLines().map { it.toFloat() }
    assertEquals(expected[0], face.score, 0.001f)
    assertEquals(expected[1], face.x, 0.01f)
    assertEquals(expected[4], face.height, 0.01f)
    for (i in 0 until 10) assertEquals(expected[5 + i], face.points[i], 0.01f)
    val m = FaceMath.alignment(face.points)
    assertEquals(0.8939f, m[0], 0.001f)
    assertEquals(-143.842f, m[2], 0.05f)
    assertTrue(m[3] < 0)
  }
}
