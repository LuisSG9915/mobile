# Respaldo honesto (bloque 1)

**Por qué.** En el móvil de prueba (Huawei, Android 16, app 1.1.2) el respaldo llevaba 8 días sin
subir nada y la pantalla decía «100 % · Todo al día · Último respaldo: ahora mismo».

**Objetivo.** Si el respaldo no puede ver o subir algo, la app lo dice y explica cómo arreglarlo.
Un escaneo con acceso parcial nunca borra estado local.

**Fuera de alcance.** Subida nativa independiente de la app, gestos del visor, secrets de GitHub.

## Diseño

1. **Acceso a fotos.** `getMediaAccess()` devuelve `all`, `limited` o `none`. expo responde
   `granted: true` también con acceso parcial, así que `granted` no basta.
2. **Escaneo seguro.** Con acceso parcial se recorre siempre todo lo visible y se conserva lo ya
   respaldado. Solo se retira lo pendiente cuando el usuario cambia la selección de álbumes. No se
   permite excluir un álbum partiendo de «todos» ni liberar espacio hasta tener acceso completo.
3. **Recuperación.** Se guarda por usuario el acceso del último escaneo. Si no era `all` y ahora sí,
   el siguiente escaneo recorre toda la biblioteca. Al actualizar la app no hay valor guardado, por
   lo que se hace una vez y recupera los huecos de versiones anteriores. También se reintentan los
   elementos que habían agotado sus intentos.
4. **Estado real.** «Todo al día» exige acceso completo y cero errores. El porcentaje solo llega a
   100 si está todo. «Última subida» viene del servidor; «Última revisión» es la hora del escaneo.
5. **Sesión.** 90 días, renovada como mucho una vez al día al abrir la app. Solo renueva
   `/api/auth/get-session`: las rutas `/v1` no reenvían la cookie nueva y gastaban la renovación. Las sesiones siguen
   siendo revocables desde Ajustes.
6. **Guía de batería.** En Android, una tarjeta en Respaldo explica cómo evitar que el sistema cierre
   la app, con pasos propios para Huawei/Honor. Se puede ocultar.
7. **Archivo ilegible.** Con acceso completo, el archivo se borró del teléfono y sale de la cola. Con
   acceso parcial queda como error, con el motivo en español, hasta recuperar el acceso.

## Alternativas

- **Bloquear el respaldo con acceso parcial.** Más simple, pero castiga a quien lo eligió a propósito.
- **Pedir la exención de batería con un módulo nativo.** Exige permiso y revisión de Play; se
  prefiere abrir los ajustes del sistema.
- **Elegida: continuar con lo visible, avisar y no borrar nada.**
