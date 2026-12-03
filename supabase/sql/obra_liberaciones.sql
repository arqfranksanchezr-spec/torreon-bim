-- Actas de liberación de Control de Obra y sus firmas (función "liberaciones").
-- Solo la función de Supabase escribe en estas tablas (con la llave de servicio); RLS activo sin políticas
-- deja cerrado el acceso directo desde el navegador.

create table if not exists public.obra_liberaciones (
  id uuid primary key default gen_random_uuid(),
  project_id text not null,
  numero bigint not null,
  especialidad text not null,
  titulo text not null,
  estado text not null default 'pendiente' check (estado in ('pendiente', 'aprobada', 'rechazada')),
  revision_ids uuid[] not null,
  snapshot jsonb not null,          -- contenido congelado al solicitar (revisiones, chequeos, elementos)
  hash text not null,               -- SHA-256 del snapshot; va impreso en el PDF
  nota_solicitud text,
  solicitado_por_email text not null,
  solicitado_por_nombre text not null,
  solicitado_en timestamptz not null default now(),
  resuelto_por_email text,
  resuelto_por_nombre text,
  resuelto_en timestamptz,
  nota_resolucion text,
  motivo_rechazo text,
  pdf_file_id text,
  pdf_nombre text,
  unique (project_id, numero)
);
create index if not exists obra_liberaciones_proyecto on public.obra_liberaciones (project_id, estado);

create table if not exists public.obra_liberacion_firmas (
  id uuid primary key default gen_random_uuid(),
  liberacion_id uuid not null references public.obra_liberaciones (id) on delete cascade,
  rol text not null check (rol in ('residente', 'supervisor')),
  accion text not null check (accion in ('solicita', 'aprueba', 'rechaza')),
  nombre text not null,
  email text not null,
  trimble_id text,
  firma_png text,                   -- data URL PNG de la firma dibujada
  nota text,
  hash text not null,               -- huella del contenido que se firmó
  firmado_en timestamptz not null default now()
);
create index if not exists obra_liberacion_firmas_acta on public.obra_liberacion_firmas (liberacion_id);

alter table public.obra_liberaciones enable row level security;
alter table public.obra_liberacion_firmas enable row level security;
