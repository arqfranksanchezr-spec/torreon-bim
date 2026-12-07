// Función "flujos" de Supabase (Deno). Recibe todas las acciones de la extensión.
// Cada petición se valida contra Trimble Connect con el token del usuario:
// si Trimble no reconoce al usuario como miembro del proyecto, no se hace nada.

import { createClient } from "jsr:@supabase/supabase-js@2";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const MAIL_FROM = Deno.env.get("MAIL_FROM") ?? "Flujos Torreón <onboarding@resend.dev>";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const HOST_VALIDO = /^https:\/\/app\d*\.connect\.trimble\.com\/tc\/api\/2\.0$/;

type Usuario = { email: string; nombre: string };
type Paso = { nombre: string; responsable_email: string; responsable_nombre?: string };
type Ctx = { token: string; host: string; projectId: string; yo: Usuario };

class ErrorCliente extends Error {
  constructor(msg: string, public status = 400) { super(msg); }
}

function json(cuerpo: unknown, status = 200) {
  return new Response(JSON.stringify(cuerpo), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

async function tc(c: Pick<Ctx, "token" | "host">, ruta: string) {
  const r = await fetch(`${c.host}${ruta}`, { headers: { Authorization: `Bearer ${c.token}` } });
  if (r.status === 401) throw new ErrorCliente("La sesión de Trimble venció. Recarga la extensión.", 401);
  if (!r.ok) throw new ErrorCliente(`Trimble respondió ${r.status} en ${ruta}`, 502);
  return r.json();
}

const igual = (a?: string, b?: string) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();
const ahora = () => new Date().toISOString();

// ---------------------------------------------------------------- correo

async function enviarCorreo(flujoId: string, para: string, asunto: string, texto: string, c: Ctx) {
  if (!para) return;
  if (!RESEND_API_KEY) {
    await evento(flujoId, null, "Aviso sin enviar", `No hay servicio de correo configurado. Destinatario: ${para}. ${asunto}`, c.yo);
    return;
  }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: MAIL_FROM,
      to: [para],
      subject: asunto,
      html: `<p>${texto.replace(/\n/g, "<br>")}</p><p style="color:#888">Mensaje automático de la extensión Torreón BIM en Trimble Connect.</p>`,
    }),
  });
  const ok = r.ok;
  await evento(
    flujoId, null,
    ok ? "Envió el correo de aviso" : "Falló el correo de aviso",
    `Correo a ${para}: «${asunto}»${ok ? "" : ` (error ${r.status})`}`,
    c.yo,
  );
}

// ---------------------------------------------------------------- utilidades de datos

async function evento(flujoId: string, archivoId: string | null, tipo: string, detalle: string, actor: Usuario) {
  await db.from("flujo_eventos").insert({
    flujo_id: flujoId, archivo_id: archivoId, tipo, detalle,
    actor_email: actor.email, actor_nombre: actor.nombre,
  });
}

async function cargarFlujo(id: string, projectId: string) {
  const { data, error } = await db.from("flujos").select("*").eq("id", id).eq("project_id", projectId).single();
  if (error || !data) throw new ErrorCliente("El flujo no existe en este proyecto", 404);
  return data;
}

async function tocarFlujo(id: string, yo: Usuario) {
  await db.from("flujos").update({
    modificado_en: ahora(), modificado_por_email: yo.email, modificado_por_nombre: yo.nombre,
  }).eq("id", id);
}

const codigo = (f: { numero: number }) => `FLUJO-${f.numero}`;
const cadena = (pasos: Paso[]) => pasos.map((p) => p.nombre).join(" → ");

// ---------------------------------------------------------------- acciones

async function resumen(c: Ctx) {
  const { data: flujos, error } = await db
    .from("flujos")
    .select("*, flujo_archivos(id, nombre, paso_actual, estado)")
    .eq("project_id", c.projectId)
    .order("numero", { ascending: false });
  if (error) throw error;
  return { yo: c.yo, flujos };
}

async function detalle(c: Ctx, b: { flujoId: string }) {
  const flujo = await cargarFlujo(b.flujoId, c.projectId);
  const { data: archivos } = await db.from("flujo_archivos").select("*").eq("flujo_id", flujo.id).order("nombre");
  const { data: eventos } = await db.from("flujo_eventos").select("*").eq("flujo_id", flujo.id)
    .order("creado_en", { ascending: false }).limit(200);
  return { yo: c.yo, flujo, archivos, eventos };
}

async function crear(c: Ctx, b: {
  nombre: string; descripcion?: string; vence?: string; pasos: Paso[];
  archivos: { file_id: string; nombre: string; ruta?: string; version_id?: string }[];
}) {
  if (!b.nombre?.trim()) throw new ErrorCliente("El flujo necesita un nombre");
  if (!Array.isArray(b.pasos) || b.pasos.length < 2) throw new ErrorCliente("El flujo necesita al menos dos pasos");
  if (b.pasos.some((p) => !p.nombre?.trim() || !p.responsable_email)) throw new ErrorCliente("Cada paso necesita nombre y responsable");
  if (!Array.isArray(b.archivos) || b.archivos.length === 0) throw new ErrorCliente("Selecciona al menos un archivo");

  const { data: flujo, error } = await db.from("flujos").insert({
    project_id: c.projectId,
    nombre: b.nombre.trim(),
    descripcion: b.descripcion ?? null,
    pasos: b.pasos,
    vence: b.vence || null,
    creado_por_email: c.yo.email, creado_por_nombre: c.yo.nombre,
    modificado_por_email: c.yo.email, modificado_por_nombre: c.yo.nombre,
  }).select().single();
  if (error) throw error;

  const { error: e2 } = await db.from("flujo_archivos").insert(b.archivos.map((a) => ({
    flujo_id: flujo.id, file_id: a.file_id, nombre: a.nombre, ruta: a.ruta ?? null,
    version_id: a.version_id ?? null, paso_actual: 1, estado: "pendiente",
  })));
  if (e2) throw e2;

  const responsables = b.pasos.map((p) => `${p.nombre.toLowerCase()}: ${p.responsable_nombre || p.responsable_email}`).join("; ");
  await evento(flujo.id, null, "Creó el flujo",
    `«${flujo.nombre}»: ${cadena(b.pasos)}. Responsables: ${responsables}. Archivos (${b.archivos.length}): ${b.archivos.map((a) => a.nombre).join(", ")}.${flujo.vence ? ` Vence el ${flujo.vence}.` : ""}`,
    c.yo);

  const p1 = b.pasos[1];
  await enviarCorreo(flujo.id, p1.responsable_email,
    `${codigo(flujo)} · Te toca «${p1.nombre.toLowerCase()}»: ${flujo.nombre}`,
    `${c.yo.nombre} creó el flujo «${flujo.nombre}» en Trimble Connect y quedaste como responsable del paso «${p1.nombre}».\nArchivos: ${b.archivos.map((a) => a.nombre).join(", ")}.${flujo.vence ? `\nFecha límite: ${flujo.vence}.` : ""}`,
    c);

  return { flujo };
}

async function decidir(c: Ctx, b: { archivoId: string; decision: "aprobar" | "rechazar"; comentario?: string }) {
  const { data: archivo } = await db.from("flujo_archivos").select("*").eq("id", b.archivoId).single();
  if (!archivo) throw new ErrorCliente("Archivo no encontrado", 404);
  const flujo = await cargarFlujo(archivo.flujo_id, c.projectId);
  if (!flujo.activo) throw new ErrorCliente("El flujo está desactivado");
  if (archivo.estado !== "pendiente") throw new ErrorCliente("Este archivo no está esperando revisión");

  const pasos = flujo.pasos as Paso[];
  const paso = pasos[archivo.paso_actual];
  if (!igual(paso.responsable_email, c.yo.email)) {
    throw new ErrorCliente(`Este paso le corresponde a ${paso.responsable_nombre || paso.responsable_email}`, 403);
  }
  const nota = b.comentario?.trim() ? ` Comentario: ${b.comentario.trim()}` : "";
  const autor = pasos[0];

  if (b.decision === "rechazar") {
    if (!b.comentario?.trim()) throw new ErrorCliente("Para rechazar escribe qué hay que corregir");
    await db.from("flujo_archivos").update({ estado: "rechazado", paso_actual: 0, actualizado_en: ahora() }).eq("id", archivo.id);
    await evento(flujo.id, archivo.id, "Rechazó el archivo",
      `«${archivo.nombre}» (versión ${archivo.numero_version}) queda rechazado en el paso «${paso.nombre}».${nota}`, c.yo);
    await enviarCorreo(flujo.id, autor.responsable_email,
      `${codigo(flujo)} · Rechazado: corrige «${archivo.nombre}» — ${flujo.nombre}`,
      `${c.yo.nombre} rechazó «${archivo.nombre}» en el paso «${paso.nombre}».${nota}\nCuando subas la versión corregida a Trimble Connect, el flujo la detecta y vuelve a enviarla a revisión.`,
      c);
  } else {
    const siguiente = archivo.paso_actual + 1;
    if (siguiente >= pasos.length) {
      await db.from("flujo_archivos").update({ estado: "aprobado", actualizado_en: ahora() }).eq("id", archivo.id);
      await evento(flujo.id, archivo.id, "Aprobó el archivo",
        `«${archivo.nombre}» (versión ${archivo.numero_version}) terminó el flujo en el paso «${paso.nombre}».${nota}`, c.yo);
      const avisar = new Set([autor.responsable_email.toLowerCase(), String(flujo.creado_por_email).toLowerCase()]);
      for (const para of avisar) {
        await enviarCorreo(flujo.id, para,
          `${codigo(flujo)} · Aprobado: «${archivo.nombre}» — ${flujo.nombre}`,
          `«${archivo.nombre}» completó todos los pasos del flujo (${cadena(pasos)}). Última aprobación: ${c.yo.nombre}.${nota}`,
          c);
      }
    } else {
      const sig = pasos[siguiente];
      await db.from("flujo_archivos").update({ paso_actual: siguiente, actualizado_en: ahora() }).eq("id", archivo.id);
      await evento(flujo.id, archivo.id, "Aprobó el paso",
        `«${archivo.nombre}» pasa de «${paso.nombre}» a «${sig.nombre}».${nota}`, c.yo);
      await enviarCorreo(flujo.id, sig.responsable_email,
        `${codigo(flujo)} · Te toca «${sig.nombre.toLowerCase()}»: ${flujo.nombre}`,
        `${c.yo.nombre} aprobó «${archivo.nombre}» en el paso «${paso.nombre}». Ahora sigue tu revisión («${sig.nombre}»).${nota}`,
        c);
    }
  }
  await tocarFlujo(flujo.id, c.yo);
  return { ok: true };
}

async function revisarVersiones(c: Ctx) {
  const { data: flujos } = await db.from("flujos").select("id, numero, nombre, pasos")
    .eq("project_id", c.projectId).eq("activo", true);
  const ids = (flujos ?? []).map((f) => f.id);
  if (ids.length === 0) return { revisados: 0, cambios: [], hora: ahora() };

  const { data: archivos } = await db.from("flujo_archivos").select("*").in("flujo_id", ids);
  const cambios: string[] = [];

  for (const a of archivos ?? []) {
    let actual: { versionId?: string };
    try {
      actual = await tc(c, `/files/${a.file_id}`);
    } catch (e) {
      if (e instanceof ErrorCliente && e.status === 401) throw e;
      continue; // archivo borrado o sin acceso: se deja como está
    }
    if (!actual.versionId || actual.versionId === a.version_id) continue;

    const flujo = flujos!.find((f) => f.id === a.flujo_id)!;
    const pasos = flujo.pasos as Paso[];
    const nueva = a.numero_version + 1;
    await db.from("flujo_archivos").update({
      version_id: actual.versionId, numero_version: nueva,
      paso_actual: 1, estado: "pendiente", actualizado_en: ahora(),
    }).eq("id", a.id);
    await evento(flujo.id, a.id, "Detectó una versión nueva",
      `«${a.nombre}» tiene la versión ${nueva} en Trimble Connect. Vuelve a empezar en el paso «${pasos[1].nombre}».`,
      c.yo);
    await enviarCorreo(flujo.id, pasos[1].responsable_email,
      `${codigo(flujo)} · Versión nueva para «${pasos[1].nombre.toLowerCase()}»: ${a.nombre}`,
      `Se subió la versión ${nueva} de «${a.nombre}» en el flujo «${flujo.nombre}». Te toca revisarla («${pasos[1].nombre}»).`,
      c);
    await tocarFlujo(flujo.id, c.yo);
    cambios.push(a.nombre);
  }
  return { revisados: archivos?.length ?? 0, cambios, hora: ahora() };
}

async function cambiarEstado(c: Ctx, b: { flujoId: string; activo: boolean }) {
  const flujo = await cargarFlujo(b.flujoId, c.projectId);
  if (!igual(flujo.creado_por_email, c.yo.email)) throw new ErrorCliente("Solo quien creó el flujo puede activarlo o desactivarlo", 403);
  await db.from("flujos").update({ activo: !!b.activo }).eq("id", flujo.id);
  await evento(flujo.id, null, b.activo ? "Activó el flujo" : "Desactivó el flujo", `«${flujo.nombre}»`, c.yo);
  await tocarFlujo(flujo.id, c.yo);
  return { ok: true };
}

// ---------------------------------------------------------------- entrada

const ACCIONES: Record<string, (c: Ctx, b: any) => Promise<unknown>> = {
  resumen, detalle, crear, decidir, revisar_versiones: revisarVersiones, cambiar_estado: cambiarEstado,
};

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
    const fn = ACCIONES[accion];
    if (!fn) throw new ErrorCliente(`Acción desconocida: ${accion}`);

    // Validación: el token es de un usuario real y ese usuario pertenece al proyecto.
    const base = { token, host };
    const [me] = await Promise.all([tc(base, "/users/me"), tc(base, `/projects/${projectId}`)]);
    const yo: Usuario = {
      email: me.email,
      nombre: `${me.firstName ?? ""} ${me.lastName ?? ""}`.trim() || me.email,
    };

    return json(await fn({ token, host, projectId, yo }, cuerpo));
  } catch (e) {
    if (e instanceof ErrorCliente) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Error interno del servidor" }, 500);
  }
});
