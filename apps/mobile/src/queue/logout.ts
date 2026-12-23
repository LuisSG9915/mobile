import { signOut } from "../auth/client";
import { queryClient } from "../lib/query-client";
import { stopIndexing } from "../people/indexer";
import { cancelBackupTask } from "./background";
import { closeQueue } from "./db";
import { cancelQueue } from "./processor";

/**
 * Nativo: la cola en SQLite NO se borra al cerrar sesión (los pendientes del
 * usuario quedan sellados con su user_id y retoman si vuelve a entrar — ya no
 * se procesan bajo otra cuenta). Las caras
 * de Personas siguen la misma regla. Se cancela la pasada en vuelo, se suelta el
 * contexto, se limpia la caché remota y se cierra la sesión. Misma firma que logout.web.ts.
 */
export async function performLogout(_userId: string): Promise<void> {
  stopIndexing();
  cancelQueue();
  await cancelBackupTask();
  await closeQueue().catch(() => {});
  queryClient.clear();
  await signOut();
}

import { clearPersistedQueryCache } from "../lib/query-client";
import { clearQueueDatabase } from "./db";
import { stopForegroundUploadService } from "./foreground";
import { pauseQueueRunner } from "./runner";

export async function performCleanLogout(): Promise<void> {
  pauseQueueRunner();
  await Promise.allSettled([
    stopForegroundUploadService(),
    clearQueueDatabase(),
    clearPersistedQueryCache(),
  ]);
}
