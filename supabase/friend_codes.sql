begin;

-- Serialize this migration with profile writes while preserving profile IDs.
lock table public.profiles in share row exclusive mode;

create schema if not exists campus_internal;
revoke all on schema campus_internal from public, anon, authenticated;

create table if not exists campus_internal.friend_code_reservations (
  code text primary key
);
create table if not exists campus_internal.friend_search_limits (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  minute_start timestamptz not null,
  minute_count integer not null,
  day_start timestamptz not null,
  day_count integer not null
);
revoke all on campus_internal.friend_code_reservations, campus_internal.friend_search_limits
  from public, anon, authenticated;

create or replace function campus_internal.valid_friend_code(code text)
returns boolean language sql immutable set search_path = '' as $$
  select code collate "C" ~ '^[ACDEFHJKMNPQRTUVWXY3479]{5}$'
    and code collate "C" ~ '[A-Z]' and code collate "C" ~ '[0-9]'
$$;

-- Preserve already migrated codes when the script is run again.
insert into campus_internal.friend_code_reservations(code)
select friend_code from public.profiles where campus_internal.valid_friend_code(friend_code)
on conflict do nothing;

create or replace function campus_internal.reserve_friend_code()
returns text language plpgsql volatile set search_path = '' as $$
declare
  alphabet constant text := 'ACDEFHJKMNPQRTUVWXY3479';
  alphabet_size constant integer := length(alphabet);
  bytes bytea;
  candidate text;
  octet integer;
begin
  for attempt in 1..100 loop
    bytes := uuid_send(gen_random_uuid());
    candidate := '';
    -- The first six UUID bytes are random. Rejection sampling avoids modulo bias.
    for i in 0..5 loop
      octet := get_byte(bytes,i);
      if octet < (256 / alphabet_size) * alphabet_size then
        candidate := candidate || substr(alphabet,1 + octet % alphabet_size,1);
      end if;
      exit when length(candidate) = 5;
    end loop;
    if not campus_internal.valid_friend_code(candidate) then continue; end if;
    insert into campus_internal.friend_code_reservations(code) values (candidate)
    on conflict do nothing;
    if found then return candidate; end if;
  end loop;
  raise exception 'Could not reserve a friend code';
end $$;

update public.profiles
set friend_code = campus_internal.reserve_friend_code()
where campus_internal.valid_friend_code(friend_code) is distinct from true;

alter table public.profiles
  alter column friend_code drop default,
  drop constraint if exists campus_friend_code_format,
  add constraint campus_friend_code_format check (campus_internal.valid_friend_code(friend_code) is true);
create unique index if not exists campus_profiles_friend_code_uidx on public.profiles(friend_code);

create or replace function campus_internal.assign_friend_code()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  new.friend_code := campus_internal.reserve_friend_code();
  return new;
end $$;

drop trigger if exists campus_assign_friend_code on public.profiles;
create trigger campus_assign_friend_code before insert on public.profiles
for each row execute function campus_internal.assign_friend_code();

-- Keep the counter update committed even when a search is rate-limited.
create or replace function public.campus_find_friend(code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  viewer uuid := auth.uid();
  requested_at timestamptz := statement_timestamp();
  minute_window timestamptz := date_bin(interval '1 minute', requested_at, timestamptz '2000-01-01 00:00:00+00');
  day_window timestamptz := date_bin(interval '1 day', requested_at, timestamptz '2000-01-01 00:00:00+00');
  remaining_wait integer;
  normalized text;
  result jsonb;
begin
  if viewer is null or not exists (select 1 from public.profiles where id = viewer) then
    raise exception 'Profile required' using errcode = '42501';
  end if;

  insert into campus_internal.friend_search_limits as limits
    (user_id,minute_start,minute_count,day_start,day_count)
    values (viewer,minute_window,1,day_window,1)
  on conflict (user_id) do update set
    minute_start = greatest(limits.minute_start,excluded.minute_start),
    minute_count = case when limits.minute_start < excluded.minute_start
      then 1 else least(limits.minute_count + 1,11) end,
    day_start = greatest(limits.day_start,excluded.day_start),
    day_count = case when limits.day_start < excluded.day_start
      then 1 else least(limits.day_count + 1,101) end
  returning greatest(
    case when minute_count > 10 then ceil(extract(epoch from minute_start + interval '1 minute' - requested_at))::integer else 0 end,
    case when day_count > 100 then ceil(extract(epoch from day_start + interval '1 day' - requested_at))::integer else 0 end
  ) into remaining_wait;

  if remaining_wait > 0 then
    return jsonb_build_object('retry_after',remaining_wait);
  end if;

  normalized := upper(btrim(code) collate "C");
  if campus_internal.valid_friend_code(normalized) then
    select jsonb_build_object('id',p.id,'username',p.username) into result
    from public.profiles p where p.friend_code = normalized and p.id <> viewer;
  end if;

  return jsonb_build_object('profile',result);
end $$;

revoke execute on all functions in schema campus_internal from public, anon, authenticated;
-- The format function is used by the CHECK constraint during profile edits.
grant usage on schema campus_internal to authenticated, service_role;
grant execute on function campus_internal.valid_friend_code(text) to authenticated, service_role;
revoke execute on function public.campus_find_friend(text) from public, anon, authenticated;
grant execute on function public.campus_find_friend(text) to authenticated;

-- Remove the old unrestricted RPC if it was installed by a previous setup.
drop function if exists public.campus_find(text);
notify pgrst, 'reload schema';

commit;
