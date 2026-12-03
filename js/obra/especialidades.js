// Especialidades de las liberaciones de Control de Obra. Cada lista de chequeo pertenece a una especialidad
// y cada especialidad la aprueba su grupo de supervisión en Trimble Connect (página Team del proyecto).
// El servidor (supabase/functions/liberaciones) tiene la misma tabla y es el que decide: mantener iguales.
export const ESPECIALIDADES = [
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

export const especialidadDe = (lista) => ESPECIALIDADES.find((e) => lista && e.listas.includes(lista)) || null;
