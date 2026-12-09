-- Rental Compliance Inc. platform foundation
-- Apply in Supabase SQL Editor after reviewing the project settings.
create extension if not exists pgcrypto;
create extension if not exists btree_gist;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text,
  phone text,
  role text not null default 'landlord' check (role in ('landlord','inspector','admin')),
  created_at timestamptz not null default now()
);

create or replace function public.create_profile_for_new_user()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  insert into public.profiles (id, full_name, role)
  values (new.id, coalesce(new.raw_user_meta_data->>'full_name',''), 'landlord')
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_profile on auth.users;
create trigger on_auth_user_created_profile
after insert on auth.users
for each row execute procedure public.create_profile_for_new_user();

create or replace function public.prevent_self_role_change()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if auth.uid() is not null
     and new.role is distinct from old.role
     and not public.is_admin()
     and coalesce(auth.jwt()->>'role','') <> 'service_role' then
    raise exception 'Account roles can only be changed by an administrator.';
  end if;
  return new;
end;
$$;
drop trigger if exists profiles_role_guard on public.profiles;
create trigger profiles_role_guard before update on public.profiles
for each row execute procedure public.prevent_self_role_change();

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'admin');
$$;

create table if not exists public.properties (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.profiles(id) on delete cascade,
  street_address text not null,
  city text not null,
  state text not null default 'CA' check (state = 'CA'),
  zip_code text,
  created_at timestamptz not null default now()
);

create table if not exists public.inspectors (
  profile_id uuid primary key references public.profiles(id) on delete cascade,
  certification_number text,
  certified boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.inspector_coverage (
  id uuid primary key default gen_random_uuid(),
  inspector_id uuid not null references public.inspectors(profile_id) on delete cascade,
  city text not null,
  zip_code text,
  unique (inspector_id, city, zip_code)
);

create table if not exists public.inspector_availability (
  id uuid primary key default gen_random_uuid(),
  inspector_id uuid not null references public.inspectors(profile_id) on delete cascade,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  available boolean not null default true,
  check (ends_at > starts_at)
);

create table if not exists public.inspection_orders (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references public.properties(id),
  created_by uuid not null references public.profiles(id),
  landlord_name text not null,
  landlord_phone text not null,
  landlord_email text not null,
  tenant_name text,
  tenant_phone text,
  tenant_email text,
  inspection_type text not null default 'initial_walkthrough',
  preferred_start timestamptz,
  additional_instructions text,
  status text not null default 'submitted'
    check (status in ('submitted','dispatching','assigned','scheduled','in_progress','completed','cancelled')),
  assigned_inspector_id uuid references public.inspectors(profile_id),
  created_at timestamptz not null default now()
);

create table if not exists public.appointments (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.inspection_orders(id) on delete cascade,
  inspector_id uuid not null references public.inspectors(profile_id),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  status text not null default 'scheduled' check (status in ('scheduled','completed','cancelled')),
  created_at timestamptz not null default now(),
  check (ends_at - starts_at = interval '30 minutes'),
  exclude using gist (
    inspector_id with =,
    tstzrange(starts_at, ends_at, '[)') with &&
  ) where (status = 'scheduled')
);

create table if not exists public.inspection_reports (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references public.inspection_orders(id) on delete cascade,
  inspector_id uuid not null references public.inspectors(profile_id),
  findings text,
  violations text,
  recommendations text,
  submitted_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.inspection_photos (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.inspection_orders(id) on delete cascade,
  uploaded_by uuid not null references public.profiles(id),
  storage_path text not null,
  caption text,
  created_at timestamptz not null default now()
);

create table if not exists public.notification_log (
  id uuid primary key default gen_random_uuid(),
  order_id uuid references public.inspection_orders(id) on delete set null,
  recipient_profile_id uuid references public.profiles(id) on delete set null,
  channel text not null check (channel in ('sms','email','in_app')),
  status text not null default 'queued',
  message text,
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;
alter table public.properties enable row level security;
alter table public.inspectors enable row level security;
alter table public.inspector_coverage enable row level security;
alter table public.inspector_availability enable row level security;
alter table public.inspection_orders enable row level security;
alter table public.appointments enable row level security;
alter table public.inspection_reports enable row level security;
alter table public.inspection_photos enable row level security;
alter table public.notification_log enable row level security;

drop policy if exists "profile read self or admin" on public.profiles;
create policy "profile read self or admin" on public.profiles for select
using (id = auth.uid() or public.is_admin());
drop policy if exists "profile update self or admin" on public.profiles;
create policy "profile update self or admin" on public.profiles for update
using (id = auth.uid() or public.is_admin())
with check (id = auth.uid() or public.is_admin());

drop policy if exists "properties owner or admin" on public.properties;
create policy "properties owner or admin" on public.properties for all
using (owner_id = auth.uid() or public.is_admin())
with check (owner_id = auth.uid() or public.is_admin());

drop policy if exists "inspectors visible to signed in users" on public.inspectors;
create policy "inspectors visible to self or admin" on public.inspectors for select
using (profile_id = auth.uid() or public.is_admin());
drop policy if exists "inspectors admin manage" on public.inspectors;
create policy "inspectors admin manage" on public.inspectors for all
using (public.is_admin()) with check (public.is_admin());

drop policy if exists "coverage signed-in read" on public.inspector_coverage;
create policy "coverage inspector or admin read" on public.inspector_coverage for select
using (inspector_id = auth.uid() or public.is_admin());
drop policy if exists "coverage admin manage" on public.inspector_coverage;
create policy "coverage admin manage" on public.inspector_coverage for all
using (public.is_admin()) with check (public.is_admin());

drop policy if exists "availability inspector or admin" on public.inspector_availability;
create policy "availability inspector or admin" on public.inspector_availability for all
using (inspector_id = auth.uid() or public.is_admin())
with check (inspector_id = auth.uid() or public.is_admin());

drop policy if exists "orders landlord inspector admin read" on public.inspection_orders;
create policy "orders landlord inspector admin read" on public.inspection_orders for select
using (created_by = auth.uid() or assigned_inspector_id = auth.uid() or public.is_admin());
drop policy if exists "orders landlord create" on public.inspection_orders;
create policy "orders landlord create" on public.inspection_orders for insert
with check (
  created_by = auth.uid()
  and status = 'submitted'
  and assigned_inspector_id is null
  and exists (
    select 1 from public.properties p where p.id = property_id and p.owner_id = auth.uid()
  )
);
drop policy if exists "orders admin update" on public.inspection_orders;
create policy "orders admin update" on public.inspection_orders for update
using (public.is_admin()) with check (public.is_admin());

drop policy if exists "appointments related parties read" on public.appointments;
create policy "appointments related parties read" on public.appointments for select
using (
  public.is_admin()
  or exists (
    select 1 from public.inspection_orders o
    where o.id = order_id and o.created_by = auth.uid()
  )
  or exists (
    select 1 from public.inspection_orders o
    where o.id = order_id
      and o.assigned_inspector_id = auth.uid()
      and inspector_id = auth.uid()
  )
);
drop policy if exists "appointments admin or assigned inspector manage" on public.appointments;
create policy "appointments admin or assigned inspector manage" on public.appointments for all
using (
  public.is_admin()
  or exists (
    select 1 from public.inspection_orders o
    where o.id = order_id
      and o.assigned_inspector_id = auth.uid()
      and inspector_id = auth.uid()
  )
)
with check (
  public.is_admin()
  or exists (
    select 1 from public.inspection_orders o
    where o.id = order_id
      and o.assigned_inspector_id = auth.uid()
      and inspector_id = auth.uid()
  )
);

drop policy if exists "reports related parties read" on public.inspection_reports;
create policy "reports related parties read" on public.inspection_reports for select
using (inspector_id = auth.uid() or public.is_admin() or exists (
  select 1 from public.inspection_orders o where o.id = order_id and o.created_by = auth.uid()
));
drop policy if exists "assigned inspector submit report" on public.inspection_reports;
create policy "assigned inspector submit report" on public.inspection_reports for insert
with check (inspector_id = auth.uid() and exists (
  select 1 from public.inspection_orders o where o.id = order_id and o.assigned_inspector_id = auth.uid()
));

drop policy if exists "photos related parties read" on public.inspection_photos;
create policy "photos related parties read" on public.inspection_photos for select
using (uploaded_by = auth.uid() or public.is_admin() or exists (
  select 1 from public.inspection_orders o where o.id = order_id
    and (o.created_by = auth.uid() or o.assigned_inspector_id = auth.uid())
));
drop policy if exists "assigned inspector upload photos" on public.inspection_photos;
create policy "assigned inspector upload photos" on public.inspection_photos for insert
with check (uploaded_by = auth.uid() and exists (
  select 1 from public.inspection_orders o where o.id = order_id and o.assigned_inspector_id = auth.uid()
));

drop policy if exists "notification admin or recipient read" on public.notification_log;
create policy "notification admin or recipient read" on public.notification_log for select
using (recipient_profile_id = auth.uid() or public.is_admin());
drop policy if exists "notification admin manage" on public.notification_log;
create policy "notification admin manage" on public.notification_log for all
using (public.is_admin()) with check (public.is_admin());

-- Set the first administrator only after the owner has registered:
-- update public.profiles set role = 'admin' where id = (select id from auth.users where email = 'YOUR-ADMIN-EMAIL');
-- Run that statement manually in the Supabase SQL Editor, replacing the email.
