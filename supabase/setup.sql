begin;

alter table public.profiles add column if not exists campus_share_session uuid;
alter table public.locations alter column is_sharing set default false;

-- The browser and the write RPC both use this polygon (latitude, longitude).
create or replace function public.campus_area()
returns jsonb language sql immutable set search_path = '' as $$
  select '[[35.6707,139.6295],[35.6708,139.6431],[35.6653,139.6430],[35.6607,139.6372],[35.6608,139.6300],[35.6666,139.6292]]'::jsonb
$$;

create or replace function public.campus_contains(lat double precision, lng double precision)
returns boolean language sql immutable set search_path = '' as $$
  select point(lat,lng) <@ (
    select ('(' || string_agg(format('(%s,%s)', v->>0, v->>1), ',' order by n) || ')')::polygon
    from jsonb_array_elements(public.campus_area()) with ordinality as p(v,n)
  )
$$;

-- Hide legacy rows until their owners explicitly enable the new sharing flow.
update public.locations set is_sharing = false where is_sharing is distinct from false;
update public.profiles set campus_share_session = null where campus_share_session is not null;

alter table public.profiles enable row level security;
alter table public.friendships enable row level security;
alter table public.locations enable row level security;
do $$
declare p record;
begin
  for p in select tablename, policyname from pg_policies
    where schemaname = 'public' and tablename in ('profiles','friendships','locations')
  loop
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

revoke all on public.profiles, public.friendships, public.locations from public, anon, authenticated;
revoke all (id,username,avatar_url,friend_code,created_at,campus_share_session) on public.profiles from public, anon, authenticated;
revoke all (id,requester_id,receiver_id,status,created_at) on public.friendships from public, anon, authenticated;
revoke all (user_id,latitude,longitude,accuracy,updated_at,is_sharing) on public.locations from public, anon, authenticated;
grant select (id,username,avatar_url,friend_code,created_at) on public.profiles to authenticated;
grant update (username,avatar_url) on public.profiles to authenticated;
grant select, delete on public.friendships to authenticated;
grant insert (requester_id,receiver_id), update (status) on public.friendships to authenticated;
grant select on public.locations to authenticated;
alter table public.friendships alter column status set default 'pending';

create policy campus_profiles_read on public.profiles for select to authenticated using (
  id = (select auth.uid()) or exists (
    select 1 from public.friendships f
    where (f.requester_id = (select auth.uid()) and f.receiver_id = profiles.id)
       or (f.receiver_id = (select auth.uid()) and f.requester_id = profiles.id)
  )
);
create policy campus_profiles_edit on public.profiles for update to authenticated
using (id = (select auth.uid())) with check (
  id = (select auth.uid()) and char_length(btrim(username)) between 1 and 32
  and (avatar_url is null or avatar_url ~ ('^' || id::text || '/[a-f0-9-]+\.(jpg|png|webp)$'))
);

create policy campus_friends_read on public.friendships for select to authenticated
using ((select auth.uid()) in (requester_id,receiver_id));
create policy campus_friends_send on public.friendships for insert to authenticated
with check (requester_id = (select auth.uid()) and receiver_id <> requester_id and status = 'pending');
create policy campus_friends_accept on public.friendships for update to authenticated
using (receiver_id = (select auth.uid()) and status = 'pending')
with check (receiver_id = (select auth.uid()) and status = 'accepted');
create policy campus_friends_delete on public.friendships for delete to authenticated
using ((select auth.uid()) in (requester_id,receiver_id));

create policy campus_locations_read on public.locations for select to authenticated using (
  user_id = (select auth.uid()) or (
    is_sharing and updated_at > now() - interval '3 hours'
    and public.campus_contains(latitude,longitude) and exists (
      select 1 from public.friendships f where f.status = 'accepted' and (
        (f.requester_id = (select auth.uid()) and f.receiver_id = locations.user_id)
        or (f.receiver_id = (select auth.uid()) and f.requester_id = locations.user_id)
      )
    )
  )
);

create or replace function public.campus_profile(display_name text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or coalesce(char_length(btrim(display_name)),0) not between 1 and 32 then
    raise exception 'Invalid profile';
  end if;
  insert into public.profiles(id,username) values (auth.uid(),btrim(display_name))
  on conflict (id) do nothing;
end $$;

create or replace function public.campus_find(code text)
returns table(id uuid,username text) language sql stable security definer set search_path = '' as $$
  select p.id,p.username from public.profiles p
  where auth.uid() is not null and p.id <> auth.uid() and p.friend_code = btrim(code)
$$;

create or replace function public.campus_sharing(session_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.profiles set campus_share_session = session_id where id = auth.uid();
  if not found then raise exception 'Missing profile'; end if;
  update public.locations set is_sharing = false where user_id = auth.uid() and is_sharing;
end $$;

create or replace function public.campus_location(
  session_id uuid, lat double precision, lng double precision, meters double precision, captured_at timestamptz
) returns boolean language plpgsql security definer set search_path = '' as $$
declare active uuid;
begin
  select campus_share_session into active from public.profiles where id = auth.uid() for update;
  if active is null or active is distinct from session_id then return false; end if;
  if public.campus_contains(lat,lng) is distinct from true
    or not coalesce(meters >= 0 and meters < 'Infinity'::double precision,false)
    or captured_at is null or captured_at < now() - interval '2 minutes'
    or captured_at > now() + interval '30 seconds' then
    raise exception 'Invalid campus location';
  end if;
  insert into public.locations(user_id,latitude,longitude,accuracy,updated_at,is_sharing)
  values (auth.uid(),lat,lng,meters,least(captured_at,now()),true)
  on conflict (user_id) do update set latitude = excluded.latitude, longitude = excluded.longitude,
    accuracy = excluded.accuracy, updated_at = excluded.updated_at, is_sharing = true
  where locations.updated_at is null or locations.updated_at <= excluded.updated_at;
  return true;
end $$;

revoke execute on function public.campus_profile(text), public.campus_find(text),
  public.campus_sharing(uuid), public.campus_location(uuid,double precision,double precision,double precision,timestamptz) from public, anon;
grant execute on function public.campus_profile(text), public.campus_find(text),
  public.campus_sharing(uuid), public.campus_location(uuid,double precision,double precision,double precision,timestamptz) to authenticated;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('campus-avatars','campus-avatars',false,2097152,array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists campus_avatar_read on storage.objects;
drop policy if exists campus_avatar_insert on storage.objects;
drop policy if exists campus_avatar_delete on storage.objects;
create policy campus_avatar_read on storage.objects for select to authenticated using (
  bucket_id = 'campus-avatars' and (
    (storage.foldername(name))[1] = (select auth.uid())::text or exists (
      select 1 from public.profiles p where p.avatar_url = name
      and p.id::text = (storage.foldername(name))[1]
    )
  )
);
create policy campus_avatar_insert on storage.objects for insert to authenticated with check (
  bucket_id = 'campus-avatars' and (storage.foldername(name))[1] = (select auth.uid())::text
);
create policy campus_avatar_delete on storage.objects for delete to authenticated using (
  bucket_id = 'campus-avatars' and (storage.foldername(name))[1] = (select auth.uid())::text
);

-- Send an invalidation only. Coordinates are read again through RLS.
drop policy if exists campus_realtime_read on realtime.messages;
create policy campus_realtime_read on realtime.messages for select to authenticated using (
  extension = 'broadcast' and (select realtime.topic()) = 'campus:' || (select auth.uid())::text
);
create or replace function public.campus_notify()
returns trigger language plpgsql security definer set search_path = '' as $$
declare recipient uuid; owner_id uuid;
begin
  if tg_table_name = 'friendships' then
    perform realtime.send('{}'::jsonb,'refresh','campus:' || coalesce(new.requester_id,old.requester_id)::text,true);
    perform realtime.send('{}'::jsonb,'refresh','campus:' || coalesce(new.receiver_id,old.receiver_id)::text,true);
  else
    owner_id := new.user_id;
    for recipient in select case when requester_id = owner_id then receiver_id else requester_id end
      from public.friendships where status = 'accepted' and owner_id in (requester_id,receiver_id)
    loop
      perform realtime.send('{}'::jsonb,'refresh','campus:' || recipient::text,true);
    end loop;
  end if;
  return null;
end $$;
revoke execute on function public.campus_notify() from public, anon, authenticated;
drop trigger if exists campus_notify_locations on public.locations;
create trigger campus_notify_locations after insert or update on public.locations
for each row execute function public.campus_notify();
drop trigger if exists campus_notify_friendships on public.friendships;
create trigger campus_notify_friendships after insert or update or delete on public.friendships
for each row execute function public.campus_notify();

commit;
