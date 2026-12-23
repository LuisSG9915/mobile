// El navegador no puede pedir rangos del original sin exponer más cabeceras en el CORS de R2.
export async function loadMotionVideo(_input: {
  key: string;
  localUri: string | null;
  remoteUrl: string | null;
}): Promise<string | null> {
  return null;
}
