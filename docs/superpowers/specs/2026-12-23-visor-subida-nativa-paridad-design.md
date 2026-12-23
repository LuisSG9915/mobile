# Visor, subida sin la app abierta y paridad (bloques 3, 4 y 5)

## Visor y gestos

- El zoom se ancla a los dedos y el paneo se detiene en los bordes, con inercia.
- El doble toque solo hace zoom. Marcar favorita es cosa del botón del corazón.
- Deslizar hacia abajo cierra fotos y videos. Los controles de video quedan sobre la barra de acciones.
- Una foto se abre creciendo desde su celda y vuelve a ella si sigue siendo la misma; si no, se
  desvanece. Las animaciones usan Reanimated, que respeta «reducir movimiento» del sistema.
- El pellizco de la cuadrícula acompaña a los dedos y, al cambiar de densidad, conserva la foto tocada.

## Subida sin la app abierta (Android)

WorkManager (`BackupWorker.kt`) arranca el JS sin interfaz y procesa la cola por ventanas.

- **Por qué no un motor de subida en Kotlin:** también moriría con el proceso. Lo que sobrevive es el
  trabajo programado más el journal de partes en SQLite, y ese journal ya existe.
- **Ventanas:** 7 min; 30 min si puede pasar a primer plano (Android 11 o anterior, o Android 12–14 con
  la batería sin restringir).
- **Disparadores:** foto o video nuevos, revisión cada 6 h y, con la app viva, una ventana diferida
  10 min por si el sistema mata el proceso.
- **Archivos grandes:** la ventana se corta entre partes sin gastar un intento. Miniatura y vista
  previa se guardan hasta terminar, porque el servidor rechaza reanudar con otro tamaño.
- **Exclusión mutua:** app y worker comparten proceso y contexto de JS; basta la bandera `running`.
  Kotlin nunca abre la cola.
- **Límites:** «Forzar detención» impide cualquier ventana hasta reabrir la app. Huawei puede
  retrasarlas. Un archivo de hasta 20 MB interrumpido se reenvía entero.
- iOS conserva `expo-background-task`.

## Carpeta privada

- `media.is_private` saca el elemento de todos los listados salvo `GET /v1/private`. Al marcarlo se
  retira de los álbumes, incluidos los compartidos.
- Se abre con huella, rostro o PIN del teléfono y se cierra al salir de la app. No existe en web.
- **No es cifrado de extremo a extremo:** quien tenga la sesión puede leer el API.
- Tampoco entra en «Restaurar biblioteca», que dejaría los archivos en la galería del teléfono.

## Fotos en movimiento

Se detecta el MP4 incrustado en el JPEG (Google, Samsung y Huawei/Honor) y se reproduce desde el
visor. Sin copia local se piden solo los rangos necesarios del original. No cubre HEIC ni web.

## Personas (Android)

Agrupa las fotos por quién sale en ellas. Desactivado hasta que el usuario lo enciende.

- **Todo en el teléfono:** ninguna cara, huella ni nombre llega al servidor. La base `photos_faces.db`
  está en `noBackupFilesDir`, que Android excluye de sus copias. Va por usuario: se conserva al cerrar
  sesión y se borra al desactivar Personas o eliminar la cuenta.
- **Modelos:** YuNet detecta (640x640, BGR) y SFace calcula 128 números por cara (112x112, RGB), con
  ONNX Runtime 1.22.0. Licencias y SHA-256 en `modules/face-engine/android/src/main/assets/faces`.
- **Agrupado:** cada cara va a la persona cuya media más se le parece (coseno ≥ 0,45) o abre una nueva.
  Al final de la pasada se unen grupos parecidos (≥ 0,60), salvo si salen juntos en una foto o ambos
  tienen nombre. OpenCV recomienda 0,363 entre dos fotos; se exige más porque mezclar personas molesta
  más que separarlas.
- **Correcciones:** poner el nombre de otra persona ofrece unirlas; «No es esta persona» saca la cara
  de forma permanente; también se puede ocultar a alguien.
- **Cuándo analiza:** con la app abierta, una foto cada vez, y más despacio si hay una subida en curso.
  El intento se apunta antes de analizar: una foto que cierre la app se descarta tras tres.
- **Privado:** antes de cada pasada se consulta `GET /v1/private`; sin conexión no se analiza. Una
  coincidencia dudosa por fecha y tamaño se excluye.
- **Límites:** solo fotos presentes en el teléfono y de los álbumes elegidos. «Liberar espacio» las
  saca de Personas. No analiza videos, no funciona en web ni iOS, y los umbrales no se han ajustado
  con una biblioteca real.
