import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { getMediaAccess } from "../queue/permissions";
import type { MediaAccess } from "./media-access";

/** Acceso a la galería, releído al volver a la app (el usuario puede cambiarlo en Ajustes). */
export function useMediaAccess(): MediaAccess | null {
  const [access, setAccess] = useState<MediaAccess | null>(null);
  useEffect(() => {
    let disposed = false;
    const refresh = () => {
      void getMediaAccess()
        .then((next) => {
          if (!disposed) setAccess(next);
        })
        .catch(() => {});
    };
    refresh();
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") refresh();
    });
    return () => {
      disposed = true;
      sub.remove();
    };
  }, []);
  return access;
}
