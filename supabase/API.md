# API de Torreón BIM

Torreón BIM es una extensión de Trimble Connect con backend propio. Este documento describe el backend:
cuatro funciones de Supabase (Deno) que reciben las peticiones de la extensión, las validan contra Trimble
Connect y guardan los datos en la base de datos de Supabase.

| Función | Para qué sirve | Módulo de la extensión |
|---|---|---|
| `la` | Estado comercial y de entrega de cada apartamento (separada → entregada) y chequeos de calidad | L.A. |
| `obra` | Revisiones de control de obra sobre elementos del modelo, no conformidades, anexos, programa e inventario | Control de Obra, Seguimiento |
| `liberaciones` | Actas de liberación por especialidad con firma del residente y de la supervisión, y PDF del acta | Control de Obra → Liberaciones |
| `flujos` | Flujos documentales de aprobación por pasos, con aviso por correo | Flujos documentales |

URL base: `https://chhkcsckqfmajeisodng.supabase.co/functions/v1/<función>`

## Cómo se llama

Todas las funciones aceptan solo `POST` con JSON:

```http
POST /functions/v1/obra
Authorization: Bearer <token de Trimble Connect del usuario>
Content-Type: application/json

{ "accion": "resumen", "projectId": "<id del proyecto en Trimble>", "host": "https://app21.connect.trimble.com/tc/api/2.0", ...datos }
```

En la extensión esto lo hace `js/backend.js`: `backend(accion, datos, funcion)`, `obra(accion, datos)` y
`liberaciones(accion, datos)`.

Respuestas: `200` con el resultado en JSON, o un error `{ "error": "mensaje" }` con estos códigos:

| Código | Cuándo |
|---|---|
| 400 | Falta el proyecto, región de Trimble no válida, acción desconocida o datos incorrectos |
| 401 | Falta el token o la sesión de Trimble venció |
| 403 | El usuario no tiene permiso para esa acción |
| 502 | Trimble Connect respondió con error |
| 500 | Error interno (queda en los logs de la función en Supabase) |

## Seguridad

Cada petición pasa por las mismas validaciones (en `functions/_shared/comun.ts`, función `servir`):

1. `host` debe ser un servidor de Trimble Connect (`https://appNN.connect.trimble.com/tc/api/2.0`).
2. El token se valida con Trimble (`/users/me`) y se comprueba que el usuario pertenece al proyecto.
3. Todas las consultas a la base de datos se filtran por `projectId`.
4. Las acciones que modifican datos revisan los permisos por grupos de Trimble Connect (ver abajo).

Las funciones usan la llave de servicio de Supabase; la extensión nunca habla directo con la base de datos.
Las funciones tienen apagada la verificación JWT de Supabase, porque el token que llega es el de Trimble.

## Permisos (grupos de la página Team de Trimble Connect)

| Quién | Qué puede hacer |
|---|---|
| Administradores del proyecto | Editar L.A. y Control de Obra |
| Grupo **L.A. Editores** | Editar L.A. |
| Grupo **Control de Obra** | Registrar revisiones, cerrar NC, anexos, programa, reglas, inventario; solicitar liberaciones |
| Grupos **Supervisión …** (uno por especialidad) | Aprobar o rechazar liberaciones de su especialidad (ni un administrador aprueba sin estar en el grupo) |
| Cualquier miembro del proyecto | Ver tableros, colorear el modelo, flujos documentales |

Si un proyecto no tiene el grupo L.A. Editores o Control de Obra, cualquier miembro puede editar ese módulo.
Los nombres no distinguen mayúsculas ni tildes.

## Acciones

Las marcadas con ✎ modifican datos y exigen permiso de edición.

### `la`
| Acción | Datos | Devuelve |
|---|---|---|
| `permisos` | — | `{ puedeEditar, admin, grupo, grupoExiste, enGrupo }` |
| `resumen` | — | `{ yo, unidades }` |
| `historial` | `unidadId` | eventos de la unidad |
| `chequeos` | `unidadId` | `{ chequeos }` |
| ✎ `guardar_estado` | `unidadId, estado, si, fecha?` | unidad actualizada |
| ✎ `vincular_modelo` | `modelo_nombre?, unidades[{torre, apto, nivel?, modelo_id, object_id}]` | resultado |
| ✎ `vincular_objeto` | `unidadId, modelo_id, modelo_nombre?, object_id, nivel?` | resultado |
| ✎ `importar` | `filas[{fila, torre, apto, estados}], crearFaltantes?` | resumen de la importación |
| ✎ `guardar_chequeo` | `unidadId, estado, lista, resultados[], observaciones?, marcar?, fecha?, fotos[]?` | chequeo guardado |

Estados en orden: separada, vendida, escriturada, liberada (Liberado por Calidad), entregada.

### `obra`
| Acción | Datos | Devuelve |
|---|---|---|
| `permisos` | — | `{ puedeEditar, admin, grupo, grupoExiste, enGrupo }` |
| `resumen` | — | `{ yo, actuales, revisiones }` |
| `estado_modelos` | `modeloIds[]` | estado actual de los elementos |
| `historial_elemento` | `modeloId, objectId` | revisiones del elemento |
| `linea_tiempo` | — | fechas por elemento |
| `programa` | — | programa de obra cargado |
| `guardar_miniatura` | `modelo{id, nombre?}, imagen` | ok |
| ✎ `guardar_revision` | `modelo{id, version?, nombre?}, elementos[{object_id, nombre?, categoria?, nivel?}], estado, lista?, resultados[]?, observaciones?, fecha_ejecucion?, fotos[]?` | revisión guardada |
| ✎ `cerrar_nc` | `revisionId, nota` | ok |
| ✎ `adjuntar_anexo` | `revisionId, nombre, categoria?, tipo?, base64` | anexo |
| ✎ `completar_dato` | `revisionId, indice, valor` | ok |
| ✎ `guardar_programa` | `nombre?, archivo?, tareas[]` | ok |
| ✎ `guardar_reglas` | `reglas{lista: {niveles?, categorias?}}` | ok |
| ✎ `guardar_inventario` | `modelo{id, nombre?}, filas[{nivel?, categoria?, cantidad}]` | ok |

Estados de un elemento: no_iniciado, en_ejecucion, ejecutado. Respuestas de la lista: C, NC, NA, SI, NO o DATO.
Los elementos se guardan por GUID (`object_id`) y id del archivo del modelo, así el historial sobrevive a nuevas versiones.

### `liberaciones`
| Acción | Datos | Devuelve |
|---|---|---|
| `resumen` | — | actas, revisiones disponibles y capacidades del usuario |
| `solicitar` | `especialidad, titulo, revisionIds[], firma (imagen), nota?` | acta LIB-n (solo grupo Control de Obra) |
| `aprobar` | `actaId, firma, nota?` | acta aprobada y PDF en Trimble (solo supervisión de la especialidad) |
| `rechazar` | `actaId, motivo, firma?` | acta rechazada |
| `generar_pdf` | `actaId` | vuelve a generar el PDF del acta |

### `flujos`
| Acción | Datos | Devuelve |
|---|---|---|
| `resumen` | — | `{ yo, flujos }` |
| `detalle` | `flujoId` | `{ yo, flujo, archivos, eventos }` |
| `crear` | `nombre, descripcion?, vence?, pasos[{nombre, responsable_email}], archivos[]` | flujo FLUJO-n |
| `decidir` | `archivoId, decision (aprobar/rechazar), comentario?` | resultado |
| `revisar_versiones` | — | archivos con versión nueva en Trimble |
| `cambiar_estado` | `flujoId, activo` | ok |

## Tablas en Supabase

| Función | Tablas |
|---|---|
| `la` | `la_unidades`, `la_eventos`, `la_chequeos` |
| `obra` | `obra_revisiones`, `obra_revision_elementos`, `obra_estado_actual`, `obra_fechas_elemento`, `obra_programas`, `obra_inventario`, `obra_miniaturas` |
| `liberaciones` | `obra_liberaciones`, `obra_liberacion_firmas` (SQL en `supabase/sql/`), y lee `obra_revisiones` |
| `flujos` | `flujos`, `flujo_archivos`, `flujo_eventos` |

## Secretos (Edge Functions → Secrets)

Todos son opcionales salvo los de Supabase, que existen por defecto.

| Secreto | Función | Por defecto |
|---|---|---|
| `GRUPO_LA` | la | `L.A. Editores` |
| `GRUPO_OBRA` | obra, liberaciones | `Control de Obra` |
| `CARPETA_FOTOS_LA` | la | `L.A. - Fotos` |
| `CARPETA_FOTOS_OBRA` | obra | `Control de Obra - Fotos` |
| `CARPETA_ANEXOS_OBRA` | obra | `Control de Obra - Anexos` |
| `CARPETA_LIBERACIONES` | liberaciones | `Control de Obra - Liberaciones` |
| `RESEND_API_KEY`, `MAIL_FROM` | flujos | sin correo: el aviso queda registrado como evento |

## Código

```
supabase/
  API.md                  este documento
  functions/
    _shared/comun.ts      validación, llamadas a Trimble, archivos, permisos y servidor común
    la/index.ts
    obra/index.ts
    liberaciones/index.ts
    flujos/index.ts
  sql/                    tablas
```

Para agregar una acción: escribir la función `async (c: Ctx, b) => {...}` en el `index.ts` del módulo,
registrarla en `ACCIONES` y, si modifica datos, agregar su nombre a `edicion.acciones`.

### Desplegar

Como las funciones importan `../_shared/comun.ts`, se despliegan con la CLI de Supabase (que incluye la
carpeta `_shared`), desde la raíz del repositorio:

```bash
npx supabase login
npx supabase functions deploy la obra liberaciones flujos --project-ref chhkcsckqfmajeisodng --no-verify-jwt
```
