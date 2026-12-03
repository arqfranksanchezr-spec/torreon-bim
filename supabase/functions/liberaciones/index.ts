// Función "liberaciones" de Supabase (Deno): actas de liberación de Control de Obra por especialidad.
// El residente agrupa revisiones ejecutadas y conformes de una especialidad, firma y solicita la liberación;
// la supervisión técnica de esa especialidad la aprueba (firma) o la rechaza. Al aprobar se genera un PDF
// con el contenido, las firmas y la huella SHA-256, y se guarda en una carpeta del proyecto en Trimble Connect.
// Igual que las demás funciones, valida cada petición contra Trimble con el token del usuario, y los
// permisos salen de los grupos de la página Team de cada proyecto.

import { createClient } from "jsr:@supabase/supabase-js@2";
import { PDFDocument, PDFFont, PDFPage, rgb, StandardFonts } from "npm:pdf-lib@1.17.1";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const HOST_VALIDO = /^https:\/\/app\d*\.connect\.trimble\.com\/tc\/api\/2\.0$/;
const CARPETA_ACTAS = Deno.env.get("CARPETA_LIBERACIONES") ?? "Control de Obra - Liberaciones";
const GRUPO_RESIDENTES = Deno.env.get("GRUPO_OBRA") ?? "Control de Obra";
const MAX_FIRMA_KB = 300;
const MAX_REVISIONES = 200;

// ---------------------------------------------------------------- especialidades
// Cada lista de chequeo pertenece a una especialidad, y cada especialidad tiene su grupo de supervisión en
// Trimble Connect. Mantener igual a js/obra/especialidades.js.
export const ESPECIALIDADES: { nombre: string; grupo: string; listas: string[] }[] = [
  { nombre: "Estructura", grupo: "Supervisión Estructura",
    listas: ["Estructura", "Mampostería", "Escaleras", "Tanque", "Placa cubierta", "Piscina"] },
  { nombre: "Arquitectura y acabados", grupo: "Supervisión Arquitectura",
    listas: ["Pañete interior", "Enchape", "Estuco y pintura", "Carpintería metálica", "Carpintería en aluminio", "Carpintería en madera", "Fachadas"] },
  { nombre: "Eléctrica y RITEL", grupo: "Supervisión Eléctrica",
    listas: ["Instalaciones eléctricas: cableado", "Instalaciones eléctricas: muros", "Instalaciones eléctricas: placa", "Redes eléctricas exteriores",
      "Instalaciones eléctricas: urbanismo", "RITEL: muros", "RITEL: red TDT", "RITEL: placa", "RITEL: redes internas", "RITEL: urbanismo"] },
  { nombre: "Hidrosanitaria y gas", grupo: "Supervisión Hidrosanitaria",
    listas: ["Hidráulicas: prolongaciones", "Hidráulicas: acabados", "Hidráulicas: placas", "Instalaciones de gas"] },
  { nombre: "Protección contra incendios", grupo: "Supervisión RCI",
    listas: ["Red contra incendios", "Sistema de detección", "Sistema de extinción"] },
  { nombre: "Equipos", grupo: "Supervisión Equipos", listas: ["Ascensores"] },
];
const especialidadDe = (lista: string | null) => ESPECIALIDADES.find((e) => lista && e.listas.includes(lista));

type Usuario = { email: string; nombre: string; id?: string };
type Ctx = { token: string; host: string; projectId: string; yo: Usuario };

class ErrorCliente extends Error {
  constructor(msg: string, public status = 400) { super(msg); }
}
const json = (cuerpo: unknown, status = 200) =>
  new Response(JSON.stringify(cuerpo), { status, headers: { ...CORS, "Content-Type": "application/json" } });

async function tc(c: Pick<Ctx, "token" | "host">, ruta: string, init: RequestInit = {}) {
  const r = await fetch(`${c.host}${ruta}`, {
    ...init,
    headers: { Authorization: `Bearer ${c.token}`, ...(init.headers ?? {}) },
  });
  if (r.status === 401) throw new ErrorCliente("La sesión de Trimble venció. Recarga la extensión.", 401);
  if (!r.ok) throw new ErrorCliente(`Trimble respondió ${r.status} en ${ruta}`, 502);
  const texto = await r.text();
  return texto ? JSON.parse(texto) : {};
}

// ---------------------------------------------------------------- permisos desde Trimble Connect
const normalizar = (t: unknown) =>
  String(t ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
const lista = (r: any): any[] => (Array.isArray(r) ? r : r?.items ?? r?.data ?? []);

type Capacidades = { admin: boolean; residente: boolean; supervisa: string[]; gruposFaltantes: string[] };

// Lee una sola vez el rol y los grupos del usuario en el proyecto.
async function capacidades(c: Ctx): Promise<Capacidades> {
  const cap: Capacidades = { admin: false, residente: false, supervisa: [], gruposFaltantes: [] };
  if (c.yo.id) {
    try {
      const u = await tc(c, `/projects/${c.projectId}/users/${c.yo.id}`);
      cap.admin = /admin/i.test(String(u.role ?? u.projectRole ?? ""));
    } catch (_) { /* sin rol legible: deciden los grupos */ }
  }
  const grupos = lista(await tc(c, `/groups?projectId=${encodeURIComponent(c.projectId)}`));
  const email = normalizar(c.yo.email);
  const soyMiembro = async (nombre: string): Promise<boolean | null> => {
    const g = grupos.find((x) => normalizar(x.name) === normalizar(nombre));
    if (!g) return null; // el grupo no existe
    return lista(await tc(c, `/groups/${g.id}/users`)).some((m) =>
      (c.yo.id && (m.id === c.yo.id || m.userId === c.yo.id || m.tiduuid === c.yo.id)) || (email && normalizar(m.email) === email));
  };
  const enResidentes = await soyMiembro(GRUPO_RESIDENTES);
  // Igual que en la función "obra": sin grupo de residentes, cualquier miembro del proyecto puede solicitar.
  cap.residente = cap.admin || enResidentes === null || enResidentes;
  // La aprobación exige estar en el grupo de supervisión: ni siquiera un administrador aprueba sin estarlo.
  for (const e of ESPECIALIDADES) {
    const m = await soyMiembro(e.grupo);
    if (m === null) cap.gruposFaltantes.push(e.grupo);
    else if (m) cap.supervisa.push(e.nombre);
  }
  return cap;
}

// ---------------------------------------------------------------- utilidades
async function sha256(texto: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texto));
  return Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join("");
}

// Serializa con las claves en orden, para que la huella no dependa del orden de las propiedades.
function canonico(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonico).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as Record<string, unknown>).sort()
      .map((k) => `${JSON.stringify(k)}:${canonico((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

function leerFirma(dataUrl: unknown): Uint8Array {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ""));
  if (!m) throw new ErrorCliente("Falta la firma.");
  const bytes = Uint8Array.from(atob(m[1]), (ch) => ch.charCodeAt(0));
  if (bytes.length > MAX_FIRMA_KB * 1024) throw new ErrorCliente("La firma es demasiado grande.");
  const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (!PNG.every((b, i) => bytes[i] === b)) throw new ErrorCliente("La firma no es una imagen PNG válida.");
  return bytes;
}

const ncAbierta = (r: any) => r.conformidad === "no_conforme" && !r.nc_cerrada;
const ensayosPendientes = (r: any) => (r.resultados || []).filter((x: any) => x.resultado === "DATO" && !x.valor).length;

// Lo que queda congelado en el acta: lo que se revisó y cómo estaba al momento de solicitar.
function fotoRevision(r: any) {
  const res = r.resultados || [];
  const cuenta = (k: string) => res.filter((x: any) => x.resultado === k).length;
  return {
    id: r.id, numero: r.numero, lista: r.lista, estado: r.estado, conformidad: r.conformidad,
    nc_cerrada: !!r.nc_cerrada, fecha_ejecucion: r.fecha_ejecucion, autor: r.autor_nombre,
    modelo: r.modelo_nombre ?? r.modelo_id ?? null, observaciones: r.observaciones ?? "",
    chequeo: { C: cuenta("C"), NC: cuenta("NC"), NA: cuenta("NA"), SI: cuenta("SI"), NO: cuenta("NO") },
    ensayos_pendientes: ensayosPendientes(r),
    fotos: (r.fotos || []).length, anexos: (r.anexos || []).length,
    elementos: (r.obra_revision_elementos || []).map((e: any) => ({
      object_id: e.object_id, nombre: e.nombre, categoria: e.categoria, nivel: e.nivel,
    })),
  };
}

async function revisionesDe(c: Ctx, ids: string[]) {
  const { data, error } = await db.from("obra_revisiones").select("*, obra_revision_elementos(*)")
    .eq("project_id", c.projectId).in("id", ids);
  if (error) throw error;
  return data ?? [];
}

// Revisiones que ya están en un acta pendiente o aprobada no pueden entrar en otra.
async function revisionesOcupadas(c: Ctx): Promise<Map<string, number>> {
  const { data, error } = await db.from("obra_liberaciones").select("numero, revision_ids")
    .eq("project_id", c.projectId).in("estado", ["pendiente", "aprobada"]);
  if (error) throw error;
  const m = new Map<string, number>();
  for (const a of data ?? []) for (const id of a.revision_ids ?? []) m.set(String(id), a.numero);
  return m;
}

// ---------------------------------------------------------------- acciones
async function resumen(c: Ctx) {
  const [cap, actas] = await Promise.all([
    capacidades(c),
    db.from("obra_liberaciones")
      .select("id, numero, especialidad, titulo, estado, revision_ids, hash, solicitado_por_nombre, solicitado_por_email, solicitado_en, resuelto_por_nombre, resuelto_en, motivo_rechazo, nota_solicitud, nota_resolucion, pdf_file_id, pdf_nombre, snapshot")
      .eq("project_id", c.projectId).order("numero", { ascending: false }),
  ]);
  if (actas.error) throw actas.error;
  return {
    yo: { email: c.yo.email, nombre: c.yo.nombre, ...cap },
    especialidades: ESPECIALIDADES,
    actas: actas.data ?? [],
  };
}

async function solicitar(c: Ctx, b: { especialidad: string; titulo: string; revisionIds: string[]; firma: string; nota?: string }) {
  const cap = await capacidades(c);
  if (!cap.residente) throw new ErrorCliente(`Solo el grupo "${GRUPO_RESIDENTES}" puede solicitar liberaciones.`, 403);
  const esp = ESPECIALIDADES.find((e) => e.nombre === b.especialidad);
  if (!esp) throw new ErrorCliente("Especialidad no válida.");
  const titulo = String(b.titulo ?? "").trim().slice(0, 200);
  if (!titulo) throw new ErrorCliente("Describe qué se libera (por ejemplo: Fundida placa nivel 3, Torre 2).");
  const ids = [...new Set((b.revisionIds ?? []).map(String))];
  if (!ids.length) throw new ErrorCliente("Selecciona al menos una revisión.");
  if (ids.length > MAX_REVISIONES) throw new ErrorCliente(`Máximo ${MAX_REVISIONES} revisiones por acta.`);
  const firma = leerFirma(b.firma);

  const revs = await revisionesDe(c, ids);
  if (revs.length !== ids.length) throw new ErrorCliente("Alguna revisión no existe en este proyecto.");
  const ocupadas = await revisionesOcupadas(c);
  const problemas: string[] = [];
  for (const r of revs) {
    const n = `REV-${r.numero}`;
    if (especialidadDe(r.lista)?.nombre !== esp.nombre) problemas.push(`${n} no es de ${esp.nombre} (lista: ${r.lista ?? "sin lista"})`);
    if (r.estado !== "ejecutado") problemas.push(`${n} no está ejecutada`);
    if (ncAbierta(r)) problemas.push(`${n} tiene una no conformidad abierta`);
    if (ocupadas.has(String(r.id))) problemas.push(`${n} ya está en LIB-${ocupadas.get(String(r.id))}`);
  }
  if (problemas.length) throw new ErrorCliente(`No se puede solicitar: ${problemas.slice(0, 5).join("; ")}${problemas.length > 5 ? "…" : ""}.`);

  const snapshot = {
    especialidad: esp.nombre, grupo_supervision: esp.grupo, titulo,
    revisiones: revs.sort((a, z) => a.numero - z.numero).map(fotoRevision),
  };
  const hash = await sha256(canonico(snapshot));
  const nota = String(b.nota ?? "").trim().slice(0, 1000) || null;

  // Número consecutivo por proyecto; si dos personas solicitan a la vez, se reintenta.
  for (let intento = 0; intento < 4; intento++) {
    const { data: ult } = await db.from("obra_liberaciones").select("numero").eq("project_id", c.projectId)
      .order("numero", { ascending: false }).limit(1);
    const numero = (ult?.[0]?.numero ?? 0) + 1;
    const { data: acta, error } = await db.from("obra_liberaciones").insert({
      project_id: c.projectId, numero, especialidad: esp.nombre, titulo, estado: "pendiente",
      revision_ids: ids, snapshot, hash, nota_solicitud: nota,
      solicitado_por_email: c.yo.email, solicitado_por_nombre: c.yo.nombre,
    }).select("id, numero").single();
    if (error) { if (error.code === "23505") continue; throw error; }
    const { error: ef } = await db.from("obra_liberacion_firmas").insert({
      liberacion_id: acta.id, rol: "residente", accion: "solicita", nombre: c.yo.nombre, email: c.yo.email,
      trimble_id: c.yo.id ?? null, firma_png: b.firma, nota, hash,
    });
    if (ef) { await db.from("obra_liberaciones").delete().eq("id", acta.id); throw ef; }
    return { acta };
  }
  throw new ErrorCliente("No se pudo numerar el acta. Intenta de nuevo.", 409);
}

async function actaParaResolver(c: Ctx, actaId: string) {
  const { data: acta } = await db.from("obra_liberaciones").select("*").eq("id", actaId).eq("project_id", c.projectId).single();
  if (!acta) throw new ErrorCliente("El acta no existe.", 404);
  if (acta.estado !== "pendiente") throw new ErrorCliente(`LIB-${acta.numero} ya fue ${acta.estado}.`);
  const esp = ESPECIALIDADES.find((e) => e.nombre === acta.especialidad)!;
  const cap = await capacidades(c);
  if (cap.gruposFaltantes.includes(esp.grupo)) {
    throw new ErrorCliente(`Falta crear el grupo "${esp.grupo}" en Trimble Connect (página Team) con los supervisores de ${esp.nombre}.`, 403);
  }
  if (!cap.supervisa.includes(esp.nombre)) {
    throw new ErrorCliente(`Solo la supervisión de ${esp.nombre} (grupo "${esp.grupo}") puede aprobar o rechazar esta acta.`, 403);
  }
  if (normalizar(acta.solicitado_por_email) === normalizar(c.yo.email)) {
    throw new ErrorCliente("Quien solicita la liberación no puede aprobarla.", 403);
  }
  // Integridad: el contenido congelado no se ha alterado desde la firma del residente.
  if (await sha256(canonico(acta.snapshot)) !== acta.hash) throw new ErrorCliente("El contenido del acta no coincide con su huella. No se puede firmar.", 409);
  return { acta, esp };
}

async function aprobar(c: Ctx, b: { actaId: string; firma: string; nota?: string }) {
  const { acta } = await actaParaResolver(c, b.actaId);
  leerFirma(b.firma); // valida antes de cambiar el estado
  // Lo que pasó en obra después de la solicitud: una no conformidad nueva o una revisión borrada impiden aprobar.
  const actuales = await revisionesDe(c, acta.revision_ids);
  const problemas: string[] = [];
  if (actuales.length !== acta.revision_ids.length) problemas.push("alguna revisión ya no existe");
  for (const r of actuales) if (ncAbierta(r)) problemas.push(`REV-${r.numero} tiene una no conformidad abierta`);
  if (problemas.length) throw new ErrorCliente(`No se puede aprobar: ${problemas.join("; ")}. Recházala para que el residente la corrija.`, 409);

  const nota = String(b.nota ?? "").trim().slice(0, 1000) || null;
  const ahora = new Date().toISOString();
  const { data: cambiada, error } = await db.from("obra_liberaciones").update({
    estado: "aprobada", resuelto_por_email: c.yo.email, resuelto_por_nombre: c.yo.nombre, resuelto_en: ahora, nota_resolucion: nota,
  }).eq("id", acta.id).eq("estado", "pendiente").select("id");
  if (error) throw error;
  if (!cambiada?.length) throw new ErrorCliente("Otra persona resolvió esta acta al mismo tiempo.", 409);
  await db.from("obra_liberacion_firmas").insert({
    liberacion_id: acta.id, rol: "supervisor", accion: "aprueba", nombre: c.yo.nombre, email: c.yo.email,
    trimble_id: c.yo.id ?? null, firma_png: b.firma, nota, hash: acta.hash,
  });
  // El PDF se intenta enseguida; si Trimble falla, el acta queda aprobada y el PDF se puede regenerar.
  try {
    const pdf = await generarPdf(c, acta.id);
    return { ok: true, pdf };
  } catch (e) {
    console.error(e);
    return { ok: true, pdf: null, aviso: "El acta quedó aprobada, pero el PDF no se pudo guardar en Trimble. Usa \"Generar PDF\"." };
  }
}

async function rechazar(c: Ctx, b: { actaId: string; motivo: string; firma?: string }) {
  const { acta } = await actaParaResolver(c, b.actaId);
  const motivo = String(b.motivo ?? "").trim().slice(0, 1000);
  if (!motivo) throw new ErrorCliente("Escribe el motivo del rechazo.");
  if (b.firma) leerFirma(b.firma);
  const firma = b.firma || null;
  const { data: cambiada, error } = await db.from("obra_liberaciones").update({
    estado: "rechazada", resuelto_por_email: c.yo.email, resuelto_por_nombre: c.yo.nombre,
    resuelto_en: new Date().toISOString(), motivo_rechazo: motivo,
  }).eq("id", acta.id).eq("estado", "pendiente").select("id");
  if (error) throw error;
  if (!cambiada?.length) throw new ErrorCliente("Otra persona resolvió esta acta al mismo tiempo.", 409);
  await db.from("obra_liberacion_firmas").insert({
    liberacion_id: acta.id, rol: "supervisor", accion: "rechaza", nombre: c.yo.nombre, email: c.yo.email,
    trimble_id: c.yo.id ?? null, firma_png: firma, nota: motivo, hash: acta.hash,
  });
  return { ok: true };
}

async function regenerarPdf(c: Ctx, b: { actaId: string }) {
  const { data: acta } = await db.from("obra_liberaciones").select("id, estado").eq("id", b.actaId).eq("project_id", c.projectId).single();
  if (!acta) throw new ErrorCliente("El acta no existe.", 404);
  if (acta.estado !== "aprobada") throw new ErrorCliente("Solo las actas aprobadas tienen PDF.");
  return { pdf: await generarPdf(c, acta.id) };
}

// ---------------------------------------------------------------- PDF
// Las fuentes estándar de PDF solo traen el juego WinAnsi: tildes y ñ sí, otros símbolos no.
const WINANSI = /[^\x20-\x7E -ÿ–—‘’“”•…€]/g;
const t = (s: unknown) => String(s ?? "").replace(/\r?\n/g, " ")
  .replace(/→/g, "->").replace(/≥/g, ">=").replace(/≤/g, "<=").replace(/⌀/g, "Ø").replace(WINANSI, "?");
const fechaCO = (iso: string | null) => iso
  ? new Date(iso).toLocaleString("es-CO", { timeZone: "America/Bogota", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" })
  : "";
const soloFecha = (d: string | null) => d ? d.slice(0, 10).split("-").reverse().join("/") : "";

class Hoja {
  doc: PDFDocument; f: PDFFont; fb: PDFFont; page!: PDFPage; y = 0; paginas: PDFPage[] = [];
  readonly W = 612; readonly H = 792; readonly M = 48; // carta, márgenes de 2/3"
  constructor(doc: PDFDocument, f: PDFFont, fb: PDFFont) { this.doc = doc; this.f = f; this.fb = fb; this.nueva(); }
  nueva() { this.page = this.doc.addPage([this.W, this.H]); this.paginas.push(this.page); this.y = this.H - this.M; }
  espacio(alto: number) { if (this.y - alto < this.M + 30) this.nueva(); }
  partir(texto: string, ancho: number, size: number, font = this.f) {
    const lineas: string[] = [];
    for (const parrafo of t(texto).split(/\s{2,}/)) {
      let linea = "";
      for (const palabra of parrafo.split(" ")) {
        const prueba = linea ? `${linea} ${palabra}` : palabra;
        if (font.widthOfTextAtSize(prueba, size) > ancho && linea) { lineas.push(linea); linea = palabra; }
        else linea = prueba;
      }
      if (linea) lineas.push(linea);
    }
    return lineas.length ? lineas : [""];
  }
  texto(s: string, o: { size?: number; bold?: boolean; x?: number; ancho?: number; color?: [number, number, number]; gap?: number } = {}) {
    const size = o.size ?? 10, font = o.bold ? this.fb : this.f, x = o.x ?? this.M, ancho = o.ancho ?? this.W - this.M - x;
    for (const l of this.partir(s, ancho, size, font)) {
      this.espacio(size + 3);
      this.page.drawText(l, { x, y: this.y - size, size, font, color: rgb(...(o.color ?? [0.12, 0.14, 0.17])) });
      this.y -= size + 3;
    }
    this.y -= o.gap ?? 0;
  }
  titulo(s: string) {
    this.espacio(30); this.y -= 8;
    this.texto(s, { size: 12, bold: true, color: [0.05, 0.33, 0.6] });
    this.page.drawLine({ start: { x: this.M, y: this.y }, end: { x: this.W - this.M, y: this.y }, thickness: 0.6, color: rgb(0.8, 0.83, 0.87) });
    this.y -= 6;
  }
  fila(celdas: string[], anchos: number[], o: { bold?: boolean; size?: number } = {}) {
    const size = o.size ?? 8.5, font = o.bold ? this.fb : this.f;
    const partes = celdas.map((cel, i) => this.partir(cel, anchos[i] - 6, size, font));
    const alto = Math.max(...partes.map((p) => p.length)) * (size + 2) + 4;
    this.espacio(alto);
    let x = this.M;
    partes.forEach((p, i) => {
      p.forEach((l, k) => this.page.drawText(l, { x: x + 3, y: this.y - 2 - size - k * (size + 2), size, font, color: rgb(0.12, 0.14, 0.17) }));
      x += anchos[i];
    });
    this.y -= alto;
    this.page.drawLine({ start: { x: this.M, y: this.y }, end: { x: this.W - this.M, y: this.y }, thickness: 0.3, color: rgb(0.88, 0.9, 0.92) });
  }
}

async function generarPdf(c: Ctx, actaId: string) {
  const { data: acta } = await db.from("obra_liberaciones").select("*").eq("id", actaId).single();
  const { data: firmas } = await db.from("obra_liberacion_firmas").select("*").eq("liberacion_id", actaId).order("firmado_en");
  const proyecto = await tc(c, `/projects/${c.projectId}`);
  const s = acta.snapshot;

  const doc = await PDFDocument.create();
  doc.setTitle(`LIB-${acta.numero} ${acta.especialidad}`);
  doc.setAuthor("Torreón BIM");
  doc.setSubject(`Acta de liberación - ${proyecto.name ?? ""}`);
  const h = new Hoja(doc, await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold));

  h.texto("TORREÓN GRUPO EMPRESARIAL · CONTROL DE OBRA", { size: 8.5, bold: true, color: [0.4, 0.45, 0.5] });
  h.texto(`ACTA DE LIBERACIÓN LIB-${acta.numero}`, { size: 18, bold: true, gap: 2 });
  h.texto(`${acta.especialidad} · ${acta.titulo}`, { size: 12, gap: 4 });
  h.texto(`Proyecto: ${proyecto.name ?? c.projectId}`, { size: 10 });
  h.texto(`Estado: APROBADA por ${acta.resuelto_por_nombre} (${acta.resuelto_por_email}) el ${fechaCO(acta.resuelto_en)}`, { size: 10 });
  h.texto(`Solicitada por ${acta.solicitado_por_nombre} (${acta.solicitado_por_email}) el ${fechaCO(acta.solicitado_en)}`, { size: 10, gap: 4 });
  if (acta.nota_solicitud) h.texto(`Nota del residente: ${acta.nota_solicitud}`, { size: 9.5 });
  if (acta.nota_resolucion) h.texto(`Nota de la supervisión: ${acta.nota_resolucion}`, { size: 9.5 });

  const elementos = s.revisiones.flatMap((r: any) => r.elementos.map((e: any) => ({ ...e, rev: r.numero })));
  h.titulo(`Revisiones incluidas (${s.revisiones.length}) · ${elementos.length} elementos`);
  const anchosR = [52, 110, 62, 70, 110, 112];
  h.fila(["Revisión", "Lista de chequeo", "Ejecución", "Elementos", "Chequeo", "Responsable"], anchosR, { bold: true });
  for (const r of s.revisiones) {
    const ch = r.chequeo, partes = [];
    if (ch.C) partes.push(`${ch.C} C`); if (ch.NC) partes.push(`${ch.NC} NC (cerrada${ch.NC > 1 ? "s" : ""})`);
    if (ch.NA) partes.push(`${ch.NA} N/A`); if (ch.SI) partes.push(`${ch.SI} SÍ`); if (ch.NO) partes.push(`${ch.NO} NO`);
    if (r.ensayos_pendientes) partes.push(`${r.ensayos_pendientes} dato(s) de ensayo pendiente(s)`);
    h.fila([`REV-${r.numero}`, r.lista ?? "", soloFecha(r.fecha_ejecucion), String(r.elementos.length), partes.join(", ") || "Sin chequeo", r.autor ?? ""], anchosR);
  }
  const conObs = s.revisiones.filter((r: any) => r.observaciones);
  if (conObs.length) {
    h.titulo("Observaciones de las revisiones");
    for (const r of conObs) h.texto(`REV-${r.numero}: ${r.observaciones}`, { size: 9, gap: 2 });
  }

  h.titulo("Elementos liberados");
  const anchosE = [70, 120, 270, 56];
  h.fila(["Nivel", "Categoría", "Elemento", "Revisión"], anchosE, { bold: true });
  const MAX_EL = 400;
  for (const e of [...elementos].sort((a, z) => String(a.nivel).localeCompare(String(z.nivel), "es", { numeric: true })).slice(0, MAX_EL)) {
    h.fila([e.nivel ?? "", e.categoria ?? "", e.nombre ?? "", `REV-${e.rev}`], anchosE);
  }
  if (elementos.length > MAX_EL) h.texto(`… y ${elementos.length - MAX_EL} elementos más (listado completo en Torreón BIM).`, { size: 9 });

  const alto = 150, ancho = (h.W - 2 * h.M - 20) / 2;
  h.espacio(alto + 60); // el título y los recuadros de firma van juntos en la misma página
  h.titulo("Firmas");
  const yTop = h.y;
  const validas = (firmas ?? []).filter((f: any) => f.accion !== "rechaza");
  for (let i = 0; i < validas.length; i++) {
    const f = validas[i], x = h.M + i * (ancho + 20);
    h.page.drawRectangle({ x, y: yTop - alto, width: ancho, height: alto, borderColor: rgb(0.8, 0.83, 0.87), borderWidth: 0.6 });
    if (f.firma_png) {
      try {
        const png = await doc.embedPng(leerFirma(f.firma_png));
        const esc = Math.min((ancho - 20) / png.width, 70 / png.height);
        h.page.drawImage(png, { x: x + 10, y: yTop - 82, width: png.width * esc, height: png.height * esc });
      } catch (_) { /* firma ilegible: quedan los datos */ }
    }
    h.page.drawLine({ start: { x: x + 10, y: yTop - 88 }, end: { x: x + ancho - 10, y: yTop - 88 }, thickness: 0.6, color: rgb(0.3, 0.3, 0.3) });
    const lineas = [
      [f.rol === "residente" ? "Residente de obra · solicita" : `Supervisión ${acta.especialidad} · aprueba`, true],
      [f.nombre, false], [f.email, false], [`Firmado: ${fechaCO(f.firmado_en)}`, false],
    ] as [string, boolean][];
    lineas.forEach(([txt, b], k) => h.page.drawText(t(txt), { x: x + 10, y: yTop - 102 - k * 12, size: 8.5, font: b ? h.fb : h.f, color: rgb(0.12, 0.14, 0.17) }));
  }
  h.y = yTop - alto - 10;
  h.texto(`Huella SHA-256 del contenido firmado: ${acta.hash}`, { size: 7.5, color: [0.4, 0.45, 0.5] });
  h.texto("Las firmas se registraron con la cuenta de Trimble Connect de cada persona. Cualquier cambio en el contenido cambia la huella.", { size: 7.5, color: [0.4, 0.45, 0.5] });

  const total = h.paginas.length;
  h.paginas.forEach((p, i) => p.drawText(t(`LIB-${acta.numero} · ${proyecto.name ?? ""} · Página ${i + 1} de ${total} · Generado por Torreón BIM`),
    { x: h.M, y: 24, size: 7.5, font: h.f, color: rgb(0.5, 0.53, 0.57) }));

  const bytes = await doc.save();
  const limpio = (x: string) => x.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\w.-]+/g, "_").replace(/_+/g, "_").slice(0, 60);
  const nombre = `LIB-${String(acta.numero).padStart(3, "0")}_${limpio(acta.especialidad)}_${limpio(acta.titulo)}.pdf`;
  const carpeta = await carpetaActas(c);
  const fileId = await subirArchivo(c, carpeta, nombre, bytes, "application/pdf");
  await db.from("obra_liberaciones").update({ pdf_file_id: fileId, pdf_nombre: nombre }).eq("id", acta.id);
  return { file_id: fileId, nombre };
}

async function carpetaActas(c: Ctx): Promise<string> {
  const { rootId } = await tc(c, `/projects/${c.projectId}`);
  const items: { id: string; name: string; type: string }[] = await tc(c, `/folders/${rootId}/items`);
  const existente = items.find((i) => i.type === "FOLDER" && i.name === CARPETA_ACTAS);
  if (existente) return existente.id;
  const nueva = await tc(c, `/folders`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: CARPETA_ACTAS, parentId: rootId }),
  });
  return nueva.id;
}

async function subirArchivo(c: Ctx, carpetaId: string, nombre: string, bytes: Uint8Array, tipo: string) {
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

// ---------------------------------------------------------------- servidor
// deno-lint-ignore no-explicit-any
const ACCIONES: Record<string, (c: Ctx, b: any) => Promise<unknown>> = {
  resumen,
  solicitar,
  aprobar,
  rechazar,
  generar_pdf: regenerarPdf,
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

    const base = { token, host };
    const [me] = await Promise.all([tc(base, "/users/me"), tc(base, `/projects/${projectId}`)]);
    const yo: Usuario = { email: me.email, id: me.id, nombre: `${me.firstName ?? ""} ${me.lastName ?? ""}`.trim() || me.email };
    return json(await fn({ token, host, projectId, yo }, cuerpo));
  } catch (e) {
    if (e instanceof ErrorCliente) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Error interno del servidor" }, 500);
  }
});
