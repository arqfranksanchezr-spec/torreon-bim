// Liberaciones de Control de Obra: el residente agrupa revisiones ejecutadas y conformes de una especialidad,
// firma y solicita la liberación; la supervisión de esa especialidad la aprueba con su firma o la rechaza.
// Al aprobar, el servidor genera el acta en PDF y la guarda en "Control de Obra - Liberaciones" en Trimble.
import { trimble } from "../trimble.js";
import { liberaciones } from "../backend.js";
import { especialidadDe } from "./especialidades.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fecha = (iso) => iso ? new Date(iso).toLocaleString("es-CO", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
const soloFecha = (d) => d ? new Date(d + "T00:00:00Z").toLocaleDateString("es-CO", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" }) : "";
const unicos = (arr) => [...new Set(arr.filter(Boolean))];
const ESTADO = {
  pendiente: { texto: "Pendiente de supervisión", clase: "azul" },
  aprobada: { texto: "Liberada", clase: "verde" },
  rechazada: { texto: "Rechazada", clase: "rojo" },
};
const ncAbierta = (r) => r.conformidad === "no_conforme" && !r.nc_cerrada;
const ensayosPendientes = (r) => (r.resultados || []).filter((x) => x.resultado === "DATO" && !x.valor).length;
const niveles = (r) => unicos((r.obra_revision_elementos || []).map((e) => e.nivel));

let raiz, aviso, revisiones = [], datos = null;

export async function montar(el, revs, fnAviso) {
  raiz = el; revisiones = revs;
  // Con una ventana abierta, los errores se muestran dentro de ella para que no queden ocultos detrás.
  aviso = (texto, tipo = "info") => {
    const caja = document.querySelector(".modal .caja");
    if (!caja || tipo !== "error") return fnAviso(texto, tipo);
    caja.querySelector(".lib-error")?.remove();
    const d = document.createElement("div");
    d.className = "aviso error lib-error";
    d.textContent = texto;
    caja.prepend(d);
    caja.scrollIntoView({ block: "start" });
  };
  raiz.innerHTML = `<p class="tenue">Cargando liberaciones…</p>`;
  await recargar();
}

export function actualizarRevisiones(revs) { revisiones = revs; if (datos) pintar(); }

async function recargar() {
  try { datos = await liberaciones("resumen"); }
  catch (e) { raiz.innerHTML = `<p class="tenue">No se pudieron cargar las liberaciones: ${esc(e.message)}</p>`; return; }
  pintar();
}

// Revisiones que ya están en un acta pendiente o liberada.
function ocupadas() {
  const m = new Map();
  for (const a of datos.actas) if (a.estado !== "rechazada") for (const id of a.revision_ids) m.set(String(id), a.numero);
  return m;
}

const puedoAprobar = (a) => a.estado === "pendiente" && datos.yo.supervisa.includes(a.especialidad)
  && a.solicitado_por_email.toLowerCase() !== datos.yo.email.toLowerCase();

function pintar() {
  const { yo, actas } = datos;
  const porFirmar = actas.filter(puedoAprobar);
  const roles = [
    yo.residente ? `<span class="chip">Puedes solicitar</span>` : "",
    ...yo.supervisa.map((e) => `<span class="chip verde">Supervisas ${esc(e)}</span>`),
  ].join(" ");
  raiz.innerHTML = `
    <div class="lib-cab">
      <div>${roles}</div>
      ${yo.residente ? `<button class="btn primario" id="l-nueva">Solicitar liberación</button>` : ""}
    </div>
    ${porFirmar.length ? `<div class="aviso lib-firmar">Tienes <b>${porFirmar.length}</b> ${porFirmar.length === 1 ? "acta pendiente" : "actas pendientes"} de tu firma.</div>` : ""}
    <table class="tabla">
      <thead><tr><th>Acta</th><th>Qué se libera</th><th>Estado</th><th>Solicitó</th><th>Supervisión</th><th>PDF</th></tr></thead>
      <tbody>${actas.length ? actas.map((a) => `<tr data-id="${a.id}" class="${puedoAprobar(a) ? "mia" : ""}">
        <td><b>LIB-${a.numero}</b><br><small class="tenue">${esc(a.especialidad)}</small></td>
        <td>${esc(a.titulo)}<br><small class="tenue">${a.revision_ids.length} ${a.revision_ids.length === 1 ? "revisión" : "revisiones"} · ${contarElementos(a)} elementos</small></td>
        <td><span class="chip ${ESTADO[a.estado].clase}">${ESTADO[a.estado].texto}</span></td>
        <td><small>${esc(a.solicitado_por_nombre)}<br><span class="tenue">${fecha(a.solicitado_en)}</span></small></td>
        <td><small>${a.resuelto_por_nombre ? `${esc(a.resuelto_por_nombre)}<br><span class="tenue">${fecha(a.resuelto_en)}</span>` : `<span class="tenue">Grupo "${esc(grupoDe(a.especialidad))}"</span>`}</small></td>
        <td>${a.pdf_file_id ? `<button class="btn enlace" data-pdf="${esc(a.pdf_file_id)}">Abrir</button>` : ""}</td></tr>`).join("")
        : `<tr><td colspan="6" class="tenue">Todavía no hay solicitudes de liberación.</td></tr>`}</tbody>
    </table>
    ${yo.gruposFaltantes.length ? `<p class="tenue"><small>Para que se puedan aprobar liberaciones, crea en Trimble Connect (página Team) estos grupos con los supervisores de cada especialidad: ${yo.gruposFaltantes.map((g) => `"${esc(g)}"`).join(", ")}.</small></p>` : ""}`;

  const nueva = raiz.querySelector("#l-nueva");
  if (nueva) nueva.onclick = abrirSolicitud;
  raiz.querySelectorAll("tr[data-id]").forEach((tr) => (tr.onclick = (ev) => { if (!ev.target.closest("[data-pdf]")) abrirActa(tr.dataset.id); }));
  raiz.querySelectorAll("[data-pdf]").forEach((b) => (b.onclick = () => abrirPdf(b.dataset.pdf)));
}

const grupoDe = (esp) => datos.especialidades.find((e) => e.nombre === esp)?.grupo || "";
const contarElementos = (a) => (a.snapshot?.revisiones || []).reduce((n, r) => n + r.elementos.length, 0);

async function abrirPdf(fileId) {
  const ventana = window.open("", "_blank");
  try { ventana.location = await trimble.urlDescarga(fileId); }
  catch (e) { ventana && ventana.close(); aviso(e.message, "error"); }
}

function modal(html) {
  const m = document.createElement("div");
  m.className = "modal";
  m.innerHTML = `<div class="caja">${html}</div>`;
  document.body.appendChild(m);
  m.onclick = (ev) => { if (ev.target === m) m.remove(); };
  return m;
}

// ---------------------------------------------------------------- firma dibujada
function padFirma(cont) {
  cont.innerHTML = `<canvas class="firma-lienzo"></canvas>
    <div class="firma-pie"><small class="tenue">Firma con el dedo, el lápiz o el mouse.</small><button type="button" class="btn enlace">Borrar</button></div>`;
  const cv = cont.querySelector("canvas");
  const W = 600, H = 200, dpr = Math.max(1, window.devicePixelRatio || 1);
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext("2d");
  g.scale(dpr, dpr); g.lineWidth = 2.4; g.lineCap = "round"; g.lineJoin = "round"; g.strokeStyle = "#14204a";
  let trazando = false, vacio = true, ultimo = null;
  const punto = (ev) => { const r = cv.getBoundingClientRect(); return { x: ((ev.clientX - r.left) / r.width) * W, y: ((ev.clientY - r.top) / r.height) * H }; };
  cv.onpointerdown = (ev) => { cv.setPointerCapture(ev.pointerId); trazando = true; ultimo = punto(ev); g.beginPath(); g.arc(ultimo.x, ultimo.y, 1.1, 0, 7); g.fillStyle = g.strokeStyle; g.fill(); vacio = false; };
  cv.onpointermove = (ev) => {
    if (!trazando) return;
    const p = punto(ev);
    g.beginPath(); g.moveTo(ultimo.x, ultimo.y); g.lineTo(p.x, p.y); g.stroke();
    ultimo = p;
  };
  cv.onpointerup = cv.onpointercancel = () => { trazando = false; };
  cont.querySelector("button").onclick = () => { g.clearRect(0, 0, W, H); vacio = true; };
  return {
    vacia: () => vacio,
    // PNG reducido a 600x200 para que pese poco
    png: () => { const c = document.createElement("canvas"); c.width = W; c.height = H; c.getContext("2d").drawImage(cv, 0, 0, W, H); return c.toDataURL("image/png"); },
  };
}

// ---------------------------------------------------------------- nueva solicitud (residente)
function abrirSolicitud() {
  const usadas = ocupadas();
  const opciones = datos.especialidades.map((e) => {
    const n = revisiones.filter((r) => especialidadDe(r.lista)?.nombre === e.nombre && r.estado === "ejecutado" && !ncAbierta(r) && !usadas.has(String(r.id))).length;
    return `<option value="${esc(e.nombre)}">${esc(e.nombre)} (${n} ${n === 1 ? "revisión lista" : "revisiones listas"})</option>`;
  }).join("");
  const m = modal(`
    <div class="panel-cab"><h2>Solicitar liberación</h2><button class="btn enlace" data-cerrar>Cerrar</button></div>
    <p class="tenue">Agrupa revisiones ejecutadas y conformes de una especialidad. La aprueba la supervisión de esa especialidad.</p>
    <label>Especialidad<select id="s-esp">${opciones}</select></label>
    <div id="s-revs"></div>
    <label>Qué se libera<input id="s-titulo" maxlength="200" placeholder="Ej.: Fundida placa entrepiso nivel 3, Torre 2"></label>
    <label>Nota para la supervisión (opcional)<textarea id="s-nota" rows="2" maxlength="1000"></textarea></label>
    <h3>Tu firma</h3>
    <div id="s-firma"></div>
    <div class="acciones"><button class="btn" data-cerrar>Cancelar</button><button class="btn primario" id="s-enviar">Firmar y solicitar</button></div>`);
  m.querySelectorAll("[data-cerrar]").forEach((b) => (b.onclick = () => m.remove()));
  const firma = padFirma(m.querySelector("#s-firma"));
  const sel = m.querySelector("#s-esp");
  const titulo = m.querySelector("#s-titulo");
  let tituloTocado = false;
  titulo.oninput = () => (tituloTocado = true);

  const pintarRevs = () => {
    const esp = sel.value;
    const deEsp = revisiones.filter((r) => especialidadDe(r.lista)?.nombre === esp);
    const listas = deEsp.filter((r) => r.estado === "ejecutado" && !ncAbierta(r) && !usadas.has(String(r.id)));
    const fuera = deEsp.length - listas.length;
    const g = datos.especialidades.find((e) => e.nombre === esp);
    m.querySelector("#s-revs").innerHTML = `
      <p class="tenue"><small>La aprueba el grupo "${esc(g.grupo)}". ${fuera === 1 ? "1 revisión de esta especialidad no aparece porque no está ejecutada, tiene una no conformidad abierta o ya está en otra acta." : fuera ? `${fuera} revisiones de esta especialidad no aparecen porque no están ejecutadas, tienen una no conformidad abierta o ya están en otra acta.` : ""}</small></p>
      ${listas.length ? `<div class="lib-revs">${listas.sort((a, z) => z.numero - a.numero).map((r) => `
        <label class="lib-rev"><input type="checkbox" value="${r.id}">
          <span><b>REV-${r.numero}</b> · ${esc(r.lista)} · ${esc(niveles(r).join(", ") || "sin nivel")}<br>
          <small class="tenue">${r.obra_revision_elementos.length} elementos · ejecución ${soloFecha(r.fecha_ejecucion)} · ${esc(r.autor_nombre)}
          ${r.nc_cerrada ? " · NC cerrada" : ""}${ensayosPendientes(r) ? ` · <span class="pendiente">ensayo pendiente</span>` : ""}</small></span></label>`).join("")}</div>`
        : `<p class="aviso">No hay revisiones listas para liberar en ${esc(esp)}.</p>`}`;
    m.querySelectorAll(".lib-rev input").forEach((c) => (c.onchange = sugerirTitulo));
  };
  const sugerirTitulo = () => {
    if (tituloTocado) return;
    const elegidas = revisiones.filter((r) => m.querySelector(`.lib-rev input[value="${r.id}"]:checked`));
    const listas = unicos(elegidas.map((r) => r.lista));
    const nivs = unicos(elegidas.flatMap(niveles));
    titulo.value = elegidas.length ? `${listas.join(", ")} – ${nivs.slice(0, 4).join(", ")}${nivs.length > 4 ? "…" : ""}` : "";
  };
  sel.onchange = () => { pintarRevs(); sugerirTitulo(); };
  pintarRevs();

  m.querySelector("#s-enviar").onclick = async (ev) => {
    const ids = [...m.querySelectorAll(".lib-rev input:checked")].map((c) => c.value);
    if (!ids.length) return aviso("Selecciona al menos una revisión.", "error");
    if (!titulo.value.trim()) return aviso("Escribe qué se libera.", "error");
    if (firma.vacia()) return aviso("Falta tu firma.", "error");
    ev.target.disabled = true;
    try {
      const r = await liberaciones("solicitar", {
        especialidad: sel.value, titulo: titulo.value.trim(), revisionIds: ids,
        nota: m.querySelector("#s-nota").value, firma: firma.png(),
      });
      m.remove();
      aviso(`LIB-${r.acta.numero} enviada a la supervisión de ${sel.value}.`);
      await recargar();
    } catch (e) { aviso(e.message, "error"); ev.target.disabled = false; }
  };
}

// ---------------------------------------------------------------- detalle, aprobación y rechazo (supervisor)
function abrirActa(id) {
  const a = datos.actas.find((x) => x.id === id);
  const s = a.snapshot;
  const els = s.revisiones.flatMap((r) => r.elementos);
  const porNivel = {};
  els.forEach((e) => (porNivel[e.nivel || "Sin nivel"] = (porNivel[e.nivel || "Sin nivel"] || 0) + 1));
  const firmar = puedoAprobar(a);
  const m = modal(`
    <div class="panel-cab"><div><small class="tenue">${esc(a.especialidad)}</small><h2>LIB-${a.numero} · ${esc(a.titulo)}</h2></div>
      <button class="btn enlace" data-cerrar>Cerrar</button></div>
    <p><span class="chip ${ESTADO[a.estado].clase}">${ESTADO[a.estado].texto}</span></p>
    <dl class="meta">
      <dt>Solicitó</dt><dd>${esc(a.solicitado_por_nombre)} · ${fecha(a.solicitado_en)}</dd>
      ${a.nota_solicitud ? `<dt>Nota</dt><dd>${esc(a.nota_solicitud)}</dd>` : ""}
      ${a.resuelto_por_nombre ? `<dt>${a.estado === "aprobada" ? "Aprobó" : "Rechazó"}</dt><dd>${esc(a.resuelto_por_nombre)} · ${fecha(a.resuelto_en)}</dd>` : `<dt>Aprueba</dt><dd>Grupo "${esc(grupoDe(a.especialidad))}"</dd>`}
      ${a.motivo_rechazo ? `<dt>Motivo</dt><dd>${esc(a.motivo_rechazo)}</dd>` : ""}
      ${a.nota_resolucion ? `<dt>Nota</dt><dd>${esc(a.nota_resolucion)}</dd>` : ""}
    </dl>
    <h3>Revisiones <small class="tenue">${s.revisiones.length}</small></h3>
    <ul class="resultados">${s.revisiones.map((r) => {
      const c = r.chequeo;
      const partes = [c.C && `${c.C} C`, c.NC && `${c.NC} NC cerrada${c.NC > 1 ? "s" : ""}`, c.NA && `${c.NA} N/A`, c.SI && `${c.SI} SÍ`, c.NO && `${c.NO} NO`].filter(Boolean);
      return `<li><span><b>REV-${r.numero}</b> · ${esc(r.lista)} · ${r.elementos.length} elementos<br>
        <small class="tenue">Ejecución ${soloFecha(r.fecha_ejecucion)} · ${esc(r.autor)}${r.observaciones ? ` · ${esc(r.observaciones)}` : ""}</small></span>
        <small>${partes.join(", ") || "Sin chequeo"}${r.ensayos_pendientes ? `<br><span class="pendiente">Ensayo pendiente</span>` : ""}</small></li>`;
    }).join("")}</ul>
    <h3>Elementos por nivel <small class="tenue">${els.length}</small></h3>
    <p>${Object.entries(porNivel).sort(([x], [z]) => x.localeCompare(z, "es", { numeric: true })).map(([n, k]) => `<span class="chip">${esc(n)}: ${k}</span>`).join(" ")}</p>
    ${a.estado === "aprobada" ? `<div class="acciones">${a.pdf_file_id
      ? `<button class="btn primario" id="a-pdf">Abrir acta en PDF</button>`
      : `<button class="btn" id="a-generar">Generar PDF</button>`}</div>` : ""}
    ${firmar ? `
      <h3>Tu decisión</h3>
      <p class="tenue"><small>Revisa en el visor 3D los elementos y las fotos de cada revisión antes de firmar.</small></p>
      <label>Nota (opcional al aprobar, obligatoria al rechazar)<textarea id="a-nota" rows="2" maxlength="1000" style="width:100%"></textarea></label>
      <div id="a-firma"></div>
      <div class="acciones"><button class="btn peligro" id="a-rechazar">Rechazar</button><button class="btn primario" id="a-aprobar">Firmar y aprobar</button></div>`
      : a.estado === "pendiente" && datos.yo.supervisa.includes(a.especialidad)
        ? `<p class="tenue"><small>Tú solicitaste esta liberación; la debe aprobar otra persona del grupo de supervisión.</small></p>` : ""}
    <p class="tenue"><small>Huella del contenido firmado: <code>${esc(a.hash.slice(0, 16))}…</code></small></p>`);
  m.querySelectorAll("[data-cerrar]").forEach((b) => (b.onclick = () => m.remove()));
  const pdf = m.querySelector("#a-pdf");
  if (pdf) pdf.onclick = () => abrirPdf(a.pdf_file_id);
  const gen = m.querySelector("#a-generar");
  if (gen) gen.onclick = async () => {
    gen.disabled = true;
    try { await liberaciones("generar_pdf", { actaId: a.id }); aviso(`PDF de LIB-${a.numero} guardado en Trimble.`); m.remove(); await recargar(); }
    catch (e) { aviso(e.message, "error"); gen.disabled = false; }
  };
  if (!firmar) return;
  const firma = padFirma(m.querySelector("#a-firma"));
  const nota = m.querySelector("#a-nota");
  const ocupar = (si) => m.querySelectorAll("#a-aprobar, #a-rechazar").forEach((b) => (b.disabled = si));
  m.querySelector("#a-aprobar").onclick = async () => {
    if (firma.vacia()) return aviso("Falta tu firma.", "error");
    ocupar(true);
    try {
      const r = await liberaciones("aprobar", { actaId: a.id, firma: firma.png(), nota: nota.value });
      m.remove();
      aviso(r.aviso || `LIB-${a.numero} aprobada. El acta en PDF quedó en "Control de Obra - Liberaciones".`, r.aviso ? "error" : "info");
      await recargar();
    } catch (e) { aviso(e.message, "error"); ocupar(false); }
  };
  m.querySelector("#a-rechazar").onclick = async () => {
    if (!nota.value.trim()) return aviso("Escribe en la nota el motivo del rechazo.", "error");
    ocupar(true);
    try {
      await liberaciones("rechazar", { actaId: a.id, motivo: nota.value, firma: firma.vacia() ? null : firma.png() });
      m.remove();
      aviso(`LIB-${a.numero} rechazada. El residente puede corregir y solicitar de nuevo.`);
      await recargar();
    } catch (e) { aviso(e.message, "error"); ocupar(false); }
  };
}
