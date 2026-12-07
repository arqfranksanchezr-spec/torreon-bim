// Función "obra" de Supabase (Deno): revisiones de control de obra sobre el modelo.
// Igual que "flujos", valida cada petición contra Trimble con el token del usuario.

import { type Accion, base64ABytes, carpetaRaiz, type Ctx, db, ErrorCliente, servir, subirArchivo, todo } from "../_shared/comun.ts";
const CARPETA_FOTOS = Deno.env.get("CARPETA_FOTOS_OBRA") ?? "Control de Obra - Fotos";
const MAX_FOTOS = 8;
const CARPETA_ANEXOS = Deno.env.get("CARPETA_ANEXOS_OBRA") ?? "Control de Obra - Anexos";
const MAX_ANEXO_MB = 15;
const MAX_ANEXOS = 10;

const ESTADOS = ["no_iniciado", "en_ejecucion", "ejecutado"];

// ---------------------------------------------------------------- fotos en Trimble Connect

const carpetaFotos = (c: Ctx) => carpetaRaiz(c, CARPETA_FOTOS);

// ---------------------------------------------------------------- acciones

// Respuesta de un ítem de la lista. Las preguntas llevan C, NC, NA, SI o NO; los datos del
// ensayo (fecha, remisión, consecutivo, psi) llevan resultado "DATO" y su valor, que puede
// llegar vacío y completarse después con completar_dato.
type Resultado = { item: string; resultado: string; tipo?: string; padre?: string; valor?: string };
const RESPUESTAS = ["C", "NC", "NA", "SI", "NO"];
const TIPOS_DATO = ["fecha", "texto", "numero"];

function validarDato(tipo: string, valor: string, item: string) {
  if (!valor) return;
  if (valor.length > 120) throw new ErrorCliente(`${item}: el valor es demasiado largo`);
  if (tipo === "fecha" && !/^\d{4}-\d{2}-\d{2}$/.test(valor)) throw new ErrorCliente(`${item}: la fecha no es válida`);
  if (tipo === "numero" && !(Number(valor) >= 0)) throw new ErrorCliente(`${item}: debe ser un número`);
}

function limpiarResultados(entrada: Resultado[]): Resultado[] {
  const salida: Resultado[] = [];
  for (const r of entrada ?? []) {
    const item = String(r?.item ?? "").trim().slice(0, 400);
    if (!item) continue;
    if (RESPUESTAS.includes(r.resultado)) salida.push({ item, resultado: r.resultado });
    else if (r.resultado === "DATO" && TIPOS_DATO.includes(r.tipo ?? "")) {
      const valor = String(r.valor ?? "").trim();
      validarDato(r.tipo!, valor, item);
      salida.push({ item, resultado: "DATO", tipo: r.tipo, padre: String(r.padre ?? "").slice(0, 400), valor });
    }
  }
  return salida;
}

type ElementoIn = { object_id: string; nombre?: string; categoria?: string; nivel?: string };

async function guardarRevision(c: Ctx, b: {
  modelo: { id: string; version?: string; nombre?: string };
  elementos: ElementoIn[];
  estado: string;
  lista?: string;
  resultados?: Resultado[];
  observaciones?: string;
  fecha_ejecucion?: string;
  fotos?: { nombre?: string; tipo?: string; base64: string }[];
}) {
  if (!b.modelo?.id) throw new ErrorCliente("Falta el modelo");
  const hoyBogota = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
  const fechaEjecucion = b.fecha_ejecucion || hoyBogota;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaEjecucion)) throw new ErrorCliente("La fecha de ejecución no es válida");
  if (fechaEjecucion > hoyBogota) throw new ErrorCliente("La fecha de ejecución no puede ser posterior a hoy");
  if (!Array.isArray(b.elementos) || b.elementos.length === 0) throw new ErrorCliente("Selecciona al menos un elemento en el modelo");
  if (b.elementos.length > 2000) throw new ErrorCliente("Máximo 2000 elementos por revisión");
  if (!ESTADOS.includes(b.estado)) throw new ErrorCliente("Indica el estado de ejecución");
  const resultados = limpiarResultados(b.resultados ?? []);
  if ((b.fotos ?? []).length > MAX_FOTOS) throw new ErrorCliente(`Máximo ${MAX_FOTOS} fotos por revisión`);

  const conformidad = resultados.some((r) => r.resultado === "NC") ? "no_conforme"
    : resultados.some((r) => r.resultado === "C" || r.resultado === "SI") ? "conforme" : "sin_chequeo";
  if (conformidad === "no_conforme" && !b.observaciones?.trim()) {
    throw new ErrorCliente("Si hay no conformidades, describe en observaciones qué se encontró");
  }

  const { data: rev, error } = await db.from("obra_revisiones").insert({
    project_id: c.projectId,
    modelo_id: b.modelo.id, modelo_version: b.modelo.version ?? null, modelo_nombre: b.modelo.nombre ?? null,
    estado: b.estado, lista: b.lista ?? null, resultados, conformidad,
    observaciones: b.observaciones?.trim() || null,
    fecha_ejecucion: fechaEjecucion,
    autor_email: c.yo.email, autor_nombre: c.yo.nombre,
  }).select().single();
  if (error) throw error;

  const vistos = new Set<string>();
  const filas = b.elementos.filter((e) => e.object_id && !vistos.has(e.object_id) && vistos.add(e.object_id)).map((e) => ({
    revision_id: rev.id, project_id: c.projectId, modelo_id: b.modelo.id,
    object_id: e.object_id, nombre: e.nombre ?? null, categoria: e.categoria ?? null, nivel: e.nivel ?? null,
  }));
  for (let i = 0; i < filas.length; i += 500) {
    const { error: e2 } = await db.from("obra_revision_elementos").insert(filas.slice(i, i + 500));
    if (e2) throw e2;
  }

  // Fotos: si alguna falla, la revisión queda guardada y se informa cuál no subió.
  const fotos: { file_id: string; nombre: string }[] = [];
  const fallidas: string[] = [];
  if (b.fotos?.length) {
    let carpeta: string | null = null;
    try { carpeta = await carpetaFotos(c); } catch (e) {
      if (e instanceof ErrorCliente && e.status === 401) throw e;
      fallidas.push(...b.fotos.map((f, i) => f.nombre || `foto ${i + 1}`));
    }
    if (carpeta) {
      const fecha = new Date().toISOString().slice(0, 10);
      for (let i = 0; i < b.fotos.length; i++) {
        const f = b.fotos[i];
        const nombre = `REV-${rev.numero}_${fecha}_${i + 1}.jpg`;
        try {
          const id = await subirArchivo(c, carpeta, nombre, base64ABytes(f.base64), f.tipo || "image/jpeg");
          fotos.push({ file_id: id, nombre });
        } catch (e) {
          if (e instanceof ErrorCliente && e.status === 401) throw e;
          console.error(e);
          fallidas.push(f.nombre || nombre);
        }
      }
      if (fotos.length) await db.from("obra_revisiones").update({ fotos }).eq("id", rev.id);
    }
  }

  return { revision: { ...rev, fotos }, elementos: filas.length, fotos_fallidas: fallidas };
}

// Anexo de una revisión (certificado de laboratorio, ensayo, acta…). Se sube uno por petición
// para no mandar archivos grandes juntos; sirve también para revisiones viejas, porque los
// resultados de laboratorio suelen llegar semanas después del vaciado.
async function adjuntarAnexo(c: Ctx, b: { revisionId: string; nombre: string; categoria?: string; tipo?: string; base64: string }) {
  const { data: rev } = await db.from("obra_revisiones").select("id, numero, anexos")
    .eq("id", b.revisionId).eq("project_id", c.projectId).single();
  if (!rev) throw new ErrorCliente("Revisión no encontrada", 404);
  if ((rev.anexos ?? []).length >= MAX_ANEXOS) throw new ErrorCliente(`La revisión ya tiene ${MAX_ANEXOS} anexos`);
  if (typeof b.base64 !== "string" || !b.base64) throw new ErrorCliente("El archivo llegó vacío");
  const bytes = base64ABytes(b.base64);
  if (bytes.length > MAX_ANEXO_MB * 1048576) throw new ErrorCliente(`Pasa de ${MAX_ANEXO_MB} MB`);
  const original = (b.nombre || "anexo").trim().replace(/[\\/:*?"<>|]+/g, "_").slice(-120);
  const nombre = `REV-${rev.numero}_${original}`;
  const carpeta = await carpetaRaiz(c, CARPETA_ANEXOS);
  const fileId = await subirArchivo(c, carpeta, nombre, bytes, b.tipo || "application/octet-stream");
  const anexo = {
    file_id: fileId, nombre, categoria: (b.categoria || "Otro").slice(0, 60), bytes: bytes.length,
    subido_por: c.yo.nombre, subido_en: new Date().toISOString(),
  };
  // Se relee la lista justo antes de escribir para no pisar otro anexo que haya entrado en paralelo.
  const { data: actual } = await db.from("obra_revisiones").select("anexos").eq("id", rev.id).single();
  await db.from("obra_revisiones").update({ anexos: [...(actual?.anexos ?? []), anexo] }).eq("id", rev.id);
  return { anexo };
}

// Completa un dato del ensayo que quedó en blanco (por ejemplo el resultado a 28 días).
async function completarDato(c: Ctx, b: { revisionId: string; indice: number; valor: string }) {
  const { data: rev } = await db.from("obra_revisiones").select("id, resultados")
    .eq("id", b.revisionId).eq("project_id", c.projectId).single();
  if (!rev) throw new ErrorCliente("Revisión no encontrada", 404);
  const resultados: Resultado[] = rev.resultados ?? [];
  const r = resultados[b.indice];
  if (!r || r.resultado !== "DATO") throw new ErrorCliente("Ese ítem no es un dato del ensayo");
  if (r.valor) throw new ErrorCliente("Ese dato ya estaba registrado");
  const valor = String(b.valor ?? "").trim();
  if (!valor) throw new ErrorCliente("Escribe el valor");
  validarDato(r.tipo ?? "texto", valor, r.item);
  resultados[b.indice] = { ...r, valor, completado_por: c.yo.nombre, completado_en: new Date().toISOString() } as Resultado;
  await db.from("obra_revisiones").update({ resultados }).eq("id", rev.id);
  return { ok: true };
}

// ---------------------------------------------------------------- programación de obra

const MAX_TAREAS = 6000;
const fechaOk = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;

async function programa(c: Ctx) {
  const { data: prog } = await db.from("obra_programas").select("*").eq("project_id", c.projectId).maybeSingle();
  const { data: inventarios } = await db.from("obra_inventario").select("*").eq("project_id", c.projectId);
  return { programa: prog ?? null, inventarios: inventarios ?? [] };
}

async function guardarPrograma(c: Ctx, b: { nombre?: string; archivo?: string; tareas: Record<string, unknown>[] }) {
  if (!Array.isArray(b.tareas) || !b.tareas.length) throw new ErrorCliente("El archivo no trae actividades");
  if (b.tareas.length > MAX_TAREAS) throw new ErrorCliente(`Máximo ${MAX_TAREAS} actividades`);
  const tareas = b.tareas.map((t) => ({
    uid: String(t.uid ?? "").slice(0, 20), id: String(t.id ?? "").slice(0, 20), wbs: String(t.wbs ?? "").slice(0, 40),
    nombre: String(t.nombre ?? "").slice(0, 250), nivel_esquema: Number(t.nivel_esquema) || 1, resumen: t.resumen === true,
    inicio: fechaOk(t.inicio), fin: fechaOk(t.fin), base_inicio: fechaOk(t.base_inicio), base_fin: fechaOk(t.base_fin),
    pct: Math.max(0, Math.min(100, Number(t.pct) || 0)),
  })).filter((t) => t.uid && t.nombre);
  const { data: previo } = await db.from("obra_programas").select("reglas").eq("project_id", c.projectId).maybeSingle();
  const uids = new Set(tareas.map((t) => t.uid));
  const reglas: Record<string, unknown> = {};
  for (const [uid, r] of Object.entries(previo?.reglas ?? {})) if (uids.has(uid)) reglas[uid] = r;
  const fila = {
    project_id: c.projectId, nombre: (b.nombre ?? "").slice(0, 200) || null, archivo: (b.archivo ?? "").slice(0, 200) || null,
    tareas, reglas, importado_por: c.yo.nombre, importado_en: new Date().toISOString(), actualizado_en: new Date().toISOString(),
  };
  const { error } = await db.from("obra_programas").upsert(fila);
  if (error) throw error;
  return { tareas: tareas.length, reglasConservadas: Object.keys(reglas).length };
}

async function guardarReglas(c: Ctx, b: { reglas: Record<string, { niveles?: string[]; categorias?: string[] }> }) {
  const limpio = (arr: unknown) => Array.isArray(arr) ? [...new Set(arr.map((x) => String(x).slice(0, 120)).filter(Boolean))].slice(0, 60) : [];
  const reglas: Record<string, { niveles: string[]; categorias: string[] }> = {};
  for (const [uid, r] of Object.entries(b.reglas ?? {})) {
    const niveles = limpio(r?.niveles), categorias = limpio(r?.categorias);
    if (niveles.length || categorias.length) reglas[String(uid).slice(0, 20)] = { niveles, categorias };
  }
  const { data, error } = await db.from("obra_programas").update({ reglas, actualizado_en: new Date().toISOString() })
    .eq("project_id", c.projectId).select("project_id");
  if (error) throw error;
  if (!data?.length) throw new ErrorCliente("Primero carga la programación");
  return { reglas: Object.keys(reglas).length };
}

async function guardarInventario(c: Ctx, b: { modelo: { id: string; nombre?: string }; filas: { nivel?: string; categoria?: string; cantidad: number }[] }) {
  if (!b.modelo?.id) throw new ErrorCliente("Falta el modelo");
  const filas = (b.filas ?? []).slice(0, 5000).map((f) => ({
    nivel: String(f.nivel ?? "").slice(0, 120), categoria: String(f.categoria ?? "").slice(0, 120),
    cantidad: Math.max(0, Math.round(Number(f.cantidad) || 0)),
  })).filter((f) => f.cantidad > 0);
  const { error } = await db.from("obra_inventario").upsert({
    project_id: c.projectId, modelo_id: b.modelo.id, modelo_nombre: b.modelo.nombre ?? null,
    filas, leido_por: c.yo.nombre, leido_en: new Date().toISOString(),
  });
  if (error) throw error;
  return { filas: filas.length, elementos: filas.reduce((a, f) => a + f.cantidad, 0) };
}

async function estadoModelos(c: Ctx, b: { modeloIds: string[] }) {
  if (!Array.isArray(b.modeloIds) || b.modeloIds.length === 0) return { elementos: [] };
  const elementos = await todo((d, h) => db.from("obra_estado_actual")
    .select("modelo_id, object_id, estado, conformidad, nc_cerrada")
    .eq("project_id", c.projectId).in("modelo_id", b.modeloIds).range(d, h));
  return { elementos };
}

async function historialElemento(c: Ctx, b: { modeloId: string; objectId: string }) {
  const { data: filas, error } = await db.from("obra_revision_elementos")
    .select("revision_id").eq("project_id", c.projectId).eq("modelo_id", b.modeloId).eq("object_id", b.objectId);
  if (error) throw error;
  const ids = (filas ?? []).map((f) => f.revision_id);
  if (ids.length === 0) return { revisiones: [] };
  const { data: revisiones } = await db.from("obra_revisiones").select("*").in("id", ids).order("creado_en", { ascending: false });
  return { revisiones };
}

async function resumen(c: Ctx) {
  const actuales = await todo((d, h) => db.from("obra_estado_actual")
    .select("estado, conformidad, nc_cerrada, nivel, categoria")
    .eq("project_id", c.projectId).range(d, h));
  const { data: revisiones, error } = await db.from("obra_revisiones")
    .select("*, obra_revision_elementos(object_id, nombre, categoria, nivel)")
    .eq("project_id", c.projectId).order("creado_en", { ascending: false }).limit(500);
  if (error) throw error;
  return { yo: c.yo, actuales, revisiones };
}

async function cerrarNc(c: Ctx, b: { revisionId: string; nota: string }) {
  if (!b.nota?.trim()) throw new ErrorCliente("Escribe cómo se corrigió la no conformidad");
  const { data: rev } = await db.from("obra_revisiones").select("id, conformidad, nc_cerrada")
    .eq("id", b.revisionId).eq("project_id", c.projectId).single();
  if (!rev) throw new ErrorCliente("Revisión no encontrada", 404);
  if (rev.conformidad !== "no_conforme") throw new ErrorCliente("Esta revisión no tiene no conformidades");
  if (rev.nc_cerrada) throw new ErrorCliente("La no conformidad ya estaba cerrada");
  await db.from("obra_revisiones").update({
    nc_cerrada: true, nc_cerrada_por: c.yo.nombre, nc_cerrada_en: new Date().toISOString(), nc_nota_cierre: b.nota.trim(),
  }).eq("id", rev.id);
  return { ok: true };
}

async function lineaTiempo(c: Ctx) {
  const elementos = await todo((d, h) => db.from("obra_fechas_elemento")
    .select("modelo_id, object_id, nivel, categoria, inicio, fin")
    .eq("project_id", c.projectId).range(d, h));
  const { data: miniaturas } = await db.from("obra_miniaturas")
    .select("modelo_id, modelo_nombre, imagen, autor_nombre, actualizado_en").eq("project_id", c.projectId);
  return { elementos, miniaturas: miniaturas ?? [] };
}

async function guardarMiniatura(c: Ctx, b: { modelo: { id: string; nombre?: string }; imagen: string }) {
  if (!b.modelo?.id) throw new ErrorCliente("Falta el modelo");
  if (!/^data:image\/(jpeg|png);base64,/.test(b.imagen ?? "")) throw new ErrorCliente("Imagen no válida");
  if (b.imagen.length > 1_500_000) throw new ErrorCliente("La imagen es demasiado grande");
  const { error } = await db.from("obra_miniaturas").upsert({
    project_id: c.projectId, modelo_id: b.modelo.id, modelo_nombre: b.modelo.nombre ?? null,
    imagen: b.imagen, autor_nombre: c.yo.nombre, actualizado_en: new Date().toISOString(),
  });
  if (error) throw error;
  return { ok: true };
}

// ---------------------------------------------------------------- entrada

const ACCIONES: Record<string, Accion> = {
  guardar_revision: guardarRevision,
  estado_modelos: estadoModelos,
  historial_elemento: historialElemento,
  resumen,
  cerrar_nc: cerrarNc,
  linea_tiempo: lineaTiempo,
  guardar_miniatura: guardarMiniatura,
  adjuntar_anexo: adjuntarAnexo,
  completar_dato: completarDato,
  programa,
  guardar_programa: guardarPrograma,
  guardar_reglas: guardarReglas,
  guardar_inventario: guardarInventario,
};

servir({
  acciones: ACCIONES,
  // Pueden modificar Control de Obra los administradores del proyecto y los miembros del grupo de Trimble
  // Connect "Control de Obra" (página Team). Si el grupo no existe en un proyecto, cualquier miembro puede
  // modificar. El nombre se puede cambiar con el secreto GRUPO_OBRA.
  edicion: {
    grupo: Deno.env.get("GRUPO_OBRA") ?? "Control de Obra",
    acciones: ["guardar_revision", "cerrar_nc", "adjuntar_anexo", "completar_dato", "guardar_programa", "guardar_reglas", "guardar_inventario"],
    modulo: "Control de Obra",
  },
});
