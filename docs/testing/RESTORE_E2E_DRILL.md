# Ensayo completo de restauración (Takeout → nube → teléfono limpio → restaurar)

Guía paso a paso para validar de extremo a extremo que la restauración en Android recupera los originales **bit a bit** (mismo SHA-256) junto con su **fecha de captura**, **álbum (carpeta)**, **favorito** y **descripción**, sin re-subir duplicados al reabrir la app.

## Cómo se reconstruyen los metadatos en Android

- **Bytes intactos:** nunca se re-codifica ni se escribe EXIF en el archivo; el SHA-256 local debe coincidir exactamente con el original en R2 y en Takeout.
- **Álbumes:** en Android un álbum de la galería corresponde a una carpeta (`RELATIVE_PATH`). Cada foto o video se guarda una sola vez en `Pictures/<álbum principal>/` (el primer álbum por `album_media.added_at` ascendente y luego por título) o en `DCIM/Restaurado/` si no pertenece a ningún álbum. Dentro de la app, todos los álbumes, favoritos y descripciones se muestran desde D1 porque el asset restaurado queda enlazado con su `remote_id`.
- **Fecha de captura:** en D1 `takenAt` guarda hora de pared tratada como UTC (`src/lib/wall-clock.ts`). Al escribir en MediaStore (`DATE_TAKEN`, que usa epoch real) se convierte con `fromWallClockUtc`, y al verificar se vuelve a convertir con `toWallClockUtc`. Nota: lo importado por Takeout o web antes de este cambio no se migra automáticamente en D1.
- **Favorito:** se escribe en `MediaStore.MediaColumns.IS_FAVORITE` (Android 11 / API 30+).
- **Descripción:** se escribe en la columna `DESCRIPTION` de MediaStore (sin alterar los bytes). Algunos fabricantes/galerías no conservan o no muestran esta columna; por eso la verificación la marca como aviso (`warn`) y no como fallo (`fail`).

## Requisitos previos

- Cuenta de prueba (aislada de la biblioteca personal).
- API desplegada con el manifiesto enriquecido (`GET /v1/media/manifest` con `mimeType`, `isFavorite`, `caption`, `albums`).
- Build nativo recompilado (dev-client o APK) que incluya `saveRestoredMedia` e `inspectMedia` en `UploadForegroundModule.kt`.
- Dispositivo Android 11+ (ej. LMR-L29 con Android 12) conectado por USB con depuración ADB habilitada.

## Dataset de prueba (Google Takeout)

Preparar una carpeta de Takeout descomprimida con **al menos 20 elementos** que cubran:

- Fotos con EXIF y fotos **sin EXIF** (p. ej. capturas de pantalla o imágenes de WhatsApp con `.json` sidecar).
- Al menos un **video** (`.mp4` o `.mov`).
- Al menos una foto **HEIC** (`.heic`).
- **2 álbumes** distintos (carpetas de álbum en Takeout).
- Al menos **una foto presente en ambos álbumes** (para verificar que se guarda una sola vez en su álbum principal y no se duplica).
- Varios elementos marcados como **favoritos** (`favorited: true` en el sidecar).
- Varios elementos con **descripción** (`description` en el sidecar).
- Elementos sueltos (solo en carpeta de año, sin álbum) para validar `DCIM/Restaurado/`.

## Procedimiento paso a paso

### 1. Generar el archivo `expected.json` desde Takeout

```bash
TAKEOUT_DIR="/ruta/al/Takeout" \
DRILL_OUT="/ruta/al/expected.json" \
pnpm --filter @photos/mobile exec vitest run src/web/takeout/drill-expected.test.ts
```

### 2. Importar el Takeout en la app web

1. Abrir `/import-takeout` en el navegador con la cuenta de prueba.
2. Seleccionar la carpeta `TAKEOUT_DIR` y completar la importación.
3. Confirmar que el resumen coincide en conteo de elementos, álbumes, favoritos y descripciones.

### 3. Verificar integridad en la nube

1. En **Ajustes → Verificar mi biblioteca**, ejecutar la verificación completa.
2. Confirmar resultado **"Todo en orden"** (0 faltantes, 0 tamaños distintos).

### 4. Preparar el teléfono limpio

1. Desinstalar la app si estaba instalada:
   ```bash
   adb uninstall com.photosR2.app
   ```
2. Borrar restos de restauraciones previas en el almacenamiento compartido (`DCIM/Restaurado` y `Pictures/<álbumes de prueba>`):
   ```bash
   adb shell rm -rf /sdcard/DCIM/Restaurado "/sdcard/Pictures/<Album1>" "/sdcard/Pictures/<Album2>"
   ```
3. Confirmar que MediaStore no conserva filas `restore-*`:
   ```bash
   adb shell content query --uri content://media/external/images/media \
     --projection _display_name --where "_display_name LIKE 'restore-%'"
   adb shell content query --uri content://media/external/video/media \
     --projection _display_name --where "_display_name LIKE 'restore-%'"
   ```
   Ambas consultas deben devolver `No result found.`.

### 5. Instalar e iniciar sesión

1. Instalar el APK / dev-client recién compilado.
2. Iniciar sesión con la cuenta de prueba.

### 6. Restaurar todo en el teléfono

1. Ir a **Ajustes → Restaurar en este teléfono**.
2. Elegir alcance **Todo → Preparar → Restaurar**.
3. Esperar a que termine ("Restauración completa", 0 fallidos, 0 corruptos).

### 7. Verificar restauración en el dispositivo

1. En la misma pantalla, pulsar **"Verificar restauración"**.
2. Revisar el resumen en pantalla (`N verificadas · 0 con problemas · Y avisos`).

### 8. Extraer el informe JSON

- Opción A: pulsar **"Compartir informe"** y enviarlo al equipo donde corre la comparación.
- Opción B (ADB, en builds debug/dev-client):
  ```bash
  adb shell run-as com.photosR2.app sh -c 'ls -1t files/restore-report-*.json | head -n 1'
  # Sustituir <archivo> por el nombre devuelto:
  adb shell run-as com.photosR2.app cat files/<archivo> > restore-report.json
  ```

### 9. Comparar contra `expected.json`

```bash
node scripts/restore-drill-compare.mjs /ruta/al/expected.json restore-report.json
```

El comando debe salir con código `0` (0 fallos). Revisar si hubo avisos (`WARN`) en descripciones.

### 10. Revisión visual en la galería del sistema

- Abrir la galería nativa / Google Fotos en modo dispositivo.
- Comprobar que aparecen las carpetas de los álbumes (`Pictures/<álbum>`) y `DCIM/Restaurado`.
- Comprobar que las fotos **sin EXIF** aparecen en su fecha original y **no** en "Hoy".
- Comprobar que los elementos marcados como favoritos tienen la estrella/corazón en la galería (Android 11+).

### 11. Confirmar 0 re-subidas en la app

1. Volver a la app y abrir la pestaña de **Respaldo**.
2. Esperar a que termine el escaneo de la galería.
3. Confirmar que muestra **0 nuevos para subir** (los archivos restaurados quedaron enlazados como `duplicate` con su `remote_id`).

---

## Registro de ejecuciones

| Fecha | Dispositivo / Android | Ítems | Resultado `compare` | Avisos (`warn`) | 0 re-subidas | Notas |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| 2026-12-15 | `sdk_gphone16k_arm64` (Android 16 / `targetSdk 36`, `ps16k`) | 16 | 16/16 SHA-256 bit a bit (`0 corruptos`, `0 fallidos`) | `datetaken=NULL` en JPEGs sin EXIF (ver H-031) | **Sí** (`16 de 16 respaldados · Todo al día`, 0 filas nuevas en D1) | Teléfono limpio (`pm clear` + `MediaStore` vacío) → `Restauración completa` en `DCIM/Restaurado/`; cuenta de prueba purgada tras la corrida |
| _Pendiente_ | LMR-L29 (Android 12) | ≥20 | — | — | — | Ensayo Takeout con álbumes múltiples tras desplegar `/v1/media/manifest` enriquecido |
