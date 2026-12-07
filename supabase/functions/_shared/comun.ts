// Código común de la API de Torreón BIM (funciones de Supabase en Deno).
// Lo usan las cuatro funciones: la, obra, flujos y liberaciones. Aquí vive todo lo que antes
// estaba copiado en cada una: validación de la petición contra Trimble Connect, llamadas a la API
// de Trimble, carpetas y carga de archivos, y permisos por grupos de la página Team.

import { createClient } from "jsr:@supabase/supabase-js@2";

export const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

// ---------------------------------------------------------------- tipos y respuestas

export type Usuario = { email: string; nombre: string; id?: string };
export type Ctx = { token: string; host: string; projectId: string; yo: Usuario };
// deno-lint-ignore no-explicit-any
export type Accion = (c: Ctx, b: any) => Promise<unknown>;

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
// Solo se aceptan los servidores de Trimble Connect (cualquier región).
export const HOST_VALIDO = /^https:\/\/app\d*\.connect\.trimble\.com\/tc\/api\/2\.0$/;

// Error que se le muestra al usuario tal cual, con su código HTTP.
export class ErrorCliente extends Error {
  constructor(msg: string, public status = 400) { super(msg); }
}

export const json = (cuerpo: unknown, status = 200) =>
  new Response(JSON.stringify(cuerpo), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ---------------------------------------------------------------- API de Trimble Connect

export async function tc(c: Pick<Ctx, "token" | "host">, ruta: string, init: RequestInit = {}) {
  const r = await fetch(`${c.host}${ruta}`, {
    ...init,
    headers: { Authorization: `Bearer ${c.token}`, ...(init.headers ?? {}) },
  });
  if (r.status === 401) throw new ErrorCliente("La sesión de Trimble venció. Recarga la extensión.", 401);
  if (!r.ok) throw new ErrorCliente(`Trimble respondió ${r.status} en ${ruta}`, 502);
  const texto = await r.text();
  return texto ? JSON.parse(texto) : {};
}

// Busca (o crea) en la raíz del proyecto la carpeta con ese nombre.
export async function carpetaRaiz(c: Ctx, nombre: string): Promise<string> {
  const { rootId } = await tc(c, `/projects/${c.projectId}`);
  const items: { id: string; name: string; type: string }[] = await tc(c, `/folders/${rootId}/items`);
  const existente = items.find((i) => i.type === "FOLDER" && i.name === nombre);
  if (existente) return existente.id;
  const nueva = await tc(c, `/folders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: nombre, parentId: rootId }),
  });
  return nueva.id;
}

// Sube un archivo a una carpeta de Trimble Connect y devuelve su id.
// Se intenta primero la carga directa; si la cuenta no la admite, se usa la carga en dos pasos
// (initiate → PUT a la URL firmada → commit).
export async function subirArchivo(c: Ctx, carpetaId: string, nombre: string, bytes: Uint8Array, tipo: string) {
  try {
    const form = new FormData();
    form.append("file", new Blob([bytes as BlobPart], { type: tipo }), nombre);
    const r = await tc(c, `/files?parentId=${encodeURIComponent(carpetaId)}`, { method: "POST", body: form });
    const archivo = Array.isArray(r) ? r[0] : r;
    if (archivo?.id) return archivo.id as string;
  } catch (e) {
    if (e instanceof ErrorCliente && e.status === 401) throw e;
  }
  const inicio = await tc(c, `/files/fs/initiate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: nombre, parentId: carpetaId, parentType: "FOLDER" }),
  });
  const put = await fetch(inicio.uploadURL ?? inicio.uploadUrl, { method: "PUT", body: bytes as unknown as BodyInit });
  if (!put.ok) throw new Error(`La carga de ${nombre} falló (${put.status})`);
  const fin = await tc(c, `/files/fs/commit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uploadId: inicio.uploadId }),
  });
  return fin.id as string;
}

export function base64ABytes(b64: string) {
  const bin = atob(b64.replace(/^data:[^;]+;base64,/, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Lee todas las filas de una consulta de Supabase, de a 1000.
export async function todo<T>(consulta: (desde: number, hasta: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
  const salida: T[] = [];
  for (let desde = 0; ; desde += 1000) {
    const { data, error } = await consulta(desde, desde + 999);
    if (error) throw error;
    salida.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return salida;
}

// ---------------------------------------------------------------- permisos desde Trimble Connect

// Compara nombres sin tildes, mayúsculas ni espacios de más ("L.A. Editores" = "l.a. editores").
export const normalizar = (t: unknown) =>
  String(t ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
// deno-lint-ignore no-explicit-any
export const lista = (r: any): any[] => (Array.isArray(r) ? r : r?.items ?? r?.data ?? []);

export async function esAdmin(c: Pick<Ctx, "token" | "host" | "projectId" | "yo">): Promise<boolean> {
  if (!c.yo.id) return false;
  try {
    const u = await tc(c, `/projects/${c.projectId}/users/${c.yo.id}`);
    return /admin/i.test(String(u.role ?? u.projectRole ?? ""));
  } catch (_) {
    return false; // si no se puede leer el rol, deciden los grupos
  }
}

// Devuelve una función que dice si el usuario está en un grupo del proyecto:
// true o false, o null si el grupo no existe. Lee la lista de grupos una sola vez.
export async function grupos(c: Ctx) {
  const todos = lista(await tc(c, `/groups?projectId=${encodeURIComponent(c.projectId)}`));
  const email = normalizar(c.yo.email);
  const id = c.yo.id;
  return async (nombre: string): Promise<boolean | null> => {
    const g = todos.find((x) => normalizar(x.name) === normalizar(nombre));
    if (!g) return null;
    return lista(await tc(c, `/groups/${g.id}/users`)).some((m) =>
      (id && (m.id === id || m.userId === id || m.tiduuid === id)) || (email && normalizar(m.email) === email));
  };
}

export type InfoPermisos = { puedeEditar: boolean; admin: boolean; grupo: string; grupoExiste: boolean; enGrupo: boolean };

// Pueden editar los administradores del proyecto y los miembros del grupo indicado.
// Si el grupo no existe en el proyecto, cualquier miembro puede editar.
export async function permisoEdicion(c: Ctx, grupo: string): Promise<InfoPermisos> {
  const info: InfoPermisos = { puedeEditar: false, admin: false, grupo, grupoExiste: false, enGrupo: false };
  info.admin = await esAdmin(c);
  if (info.admin) { info.puedeEditar = true; return info; }
  const enGrupo = await (await grupos(c))(grupo);
  info.grupoExiste = enGrupo !== null;
  info.enGrupo = enGrupo === true;
  info.puedeEditar = !info.grupoExiste || info.enGrupo;
  return info;
}

// ---------------------------------------------------------------- servidor

export type Config = {
  acciones: Record<string, Accion>;
  // Si se indica, las acciones de escritura exigen estar en el grupo (o ser administrador),
  // y se agrega la acción "permisos" para que la extensión sepa qué mostrar.
  edicion?: { grupo: string; acciones: string[]; modulo: string };
};

// Recibe cada petición: {accion, projectId, host, ...datos} con el token de Trimble en Authorization.
// Valida que el token sea de un usuario real y que ese usuario pertenezca al proyecto antes de seguir.
export function servir(cfg: Config) {
  const escritura = new Set(cfg.edicion?.acciones ?? []);
  Deno.serve(async (req) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
    if (req.method !== "POST") return json({ error: "Método no permitido" }, 405);
    try {
      const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
      const cuerpo = await req.json();
      const { accion, projectId, host } = cuerpo ?? {};
      if (!token) throw new ErrorCliente("Falta el token de Trimble", 401);
      if (!projectId || typeof projectId !== "string") throw new ErrorCliente("Falta el proyecto");
      if (!HOST_VALIDO.test(host ?? "")) throw new ErrorCliente("Región de Trimble no válida");
      const esPermisos = accion === "permisos" && !!cfg.edicion;
      const fn = cfg.acciones[accion];
      if (!fn && !esPermisos) throw new ErrorCliente(`Acción desconocida: ${accion}`);

      const base = { token, host };
      const [me] = await Promise.all([tc(base, "/users/me"), tc(base, `/projects/${projectId}`)]);
      const yo: Usuario = { email: me.email, id: me.id, nombre: `${me.firstName ?? ""} ${me.lastName ?? ""}`.trim() || me.email };
      const c: Ctx = { token, host, projectId, yo };

      if (cfg.edicion && (esPermisos || escritura.has(accion))) {
        const p = await permisoEdicion(c, cfg.edicion.grupo);
        if (esPermisos) return json(p);
        if (!p.puedeEditar) {
          throw new ErrorCliente(`No tienes permiso para modificar ${cfg.edicion.modulo}. Pide que te agreguen al grupo "${p.grupo}" en Trimble Connect.`, 403);
        }
      }
      return json(await fn(c, cuerpo));
    } catch (e) {
      if (e instanceof ErrorCliente) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: "Error interno del servidor" }, 500);
    }
  });
}
