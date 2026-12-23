import { createMiddleware } from "hono/factory";
import { createAuth } from "../auth";
import type { AppEnv } from "../env";

export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
  const auth = createAuth(c.env);
  // Sin renovar aquí: esta respuesta no reenvía la cookie nueva, así que el cliente se quedaría con
  // la antigua. La renovación ocurre en /api/auth/get-session, que sí la devuelve.
  const session = await auth.api.getSession({
    headers: c.req.raw.headers,
    query: { disableRefresh: true },
  });
  if (!session) {
    return c.json({ error: "unauthorized", message: "Inicia sesión para continuar." }, 401);
  }
  c.set("user", session.user);
  c.set("sessionId", session.session.id);
  await next();
});
