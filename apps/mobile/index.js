// `@expo/metro-runtime` debe ser el primer import para mantener Fast Refresh en web.
import "@expo/metro-runtime";
// Registrar la tarea `expo-task-manager` / `photos-backup-sync` en el ámbito global
// del bundle ANTES de `expo-router/entry`: cuando Android despierta el proceso en
// modo headless (WorkManager tras `BOOT_COMPLETED` o muerte del proceso sin Activity),
// Expo Router no monta `_layout.tsx` y sin este import falla con
// `No task registered for key expo-task-manager`.
import "./src/queue/background";
import "expo-router/entry";
