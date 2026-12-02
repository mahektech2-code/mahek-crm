-- READ ONLY. How far Area, Transport name and Standing instructions can be
-- mapped to each customer, by the same rules the call panel applies
-- (src/lib/customer-dispatch-facts.ts). It writes nothing.
--
-- For somebody authorised to read production. On the droplet, from /opt/mahekone:
--   docker compose exec -T postgres psql -U mahek -d mahekone < report-dispatch-mapping.sql
--
-- One result, in sections:
--   1 counts   per field: what the panel would show, and why not
--   2 review   customers whose sheet row is ambiguous, conflicting or name-only
--   3 saved    saved transport or instructions on a customer whose name is
--              shared: the nightly profile copy matches by name, so check these
--   4 carrier  saved transporter names that are not on the Transporters list
--
-- LIMIT: the imported sheet keeps one row per name. Two shops written under one
-- name on the tab cannot be told apart from here.

begin transaction read only;

with cust as (
  select c.id, c.name, c.kind, c.city,
         nullif(trim(c.area), '') as area,
         (c.place_source = 'gps' and c.resolved_area_id is not null) as has_map,
         upper(trim(regexp_replace(translate(c.name, chr(160), ' '), '\s+', ' ', 'g'))) as k1,
         upper(trim(regexp_replace(translate(coalesce(c.sheet_name, c.name), chr(160), ' '), '\s+', ' ', 'g'))) as k2,
         upper(regexp_replace(coalesce(c.gstin, ''), '\s', '', 'g')) as gst,
         right(regexp_replace(coalesce(c.phone, ''), '\D', '', 'g'), 10) as m1,
         right(regexp_replace(coalesce(c.whatsapp_phone, ''), '\D', '', 'g'), 10) as m2
    from customers c
   where c.deleted_at is null
),
keys as (select id, k1 as k from cust union select id, k2 from cust),
shared_name as (
  select distinct y.id
    from keys y
    join keys other on other.k = y.k and other.id <> y.id
),
sheet as (
  select r.id, r.party_key,
         nullif(trim(r.area), '') as area,
         nullif(trim(r.standing_instructions), '') as instr,
         nullif(trim(r.transport_detail), '') as transport,
         upper(regexp_replace(coalesce(r.gst_number, ''), '\s', '', 'g')) as gst,
         r.mobile_no as m1, r.whatsapp_no as m2
    from sheet_party_rows r
   where r.status = 'present'
),
hit as (
  select y.id as customer_id, s.*
    from keys y
    join sheet s on s.party_key = y.k
),
cust_mobile as (
  select id, m1 as m from cust where m1 ~ '^[6-9][0-9]{9}$'
  union select id, m2 from cust where m2 ~ '^[6-9][0-9]{9}$'
),
sheet_mobile as (
  select party_key, m1 as m from sheet where m1 is not null
  union select party_key, m2 from sheet where m2 is not null
),
judged as (
  select c.id,
         count(h.id) as rows_matched,
         bool_or(c.gst ~ '^[0-9]{2}[A-Z0-9]{13}$' and h.gst ~ '^[0-9]{2}[A-Z0-9]{13}$' and c.gst <> h.gst) as gst_conflict,
         bool_or(c.gst ~ '^[0-9]{2}[A-Z0-9]{13}$' and c.gst = h.gst) as gst_agrees,
         bool_or(exists (
           select 1
             from cust_mobile cm
            where cm.id = c.id
              and cm.m in (h.m1, h.m2)
              and not exists (select 1 from cust_mobile o where o.m = cm.m and o.id <> c.id)
              and not exists (select 1 from sheet_mobile o where o.m = cm.m and o.party_key not in (c.k1, c.k2))
         )) as mobile_agrees,
         max(h.area) as area, max(h.instr) as instr, max(h.transport) as transport
    from cust c
    join hit h on h.customer_id = c.id
   group by c.id
),
quality as (
  select c.id, c.name, c.kind, c.city, c.has_map, c.area as saved_area,
         nullif(trim(p.transporter), '') as saved_transport,
         nullif(trim(p.standing_instructions), '') as saved_instr,
         case when j.id is null then 'no_sheet_row'
              when s.id is not null then 'ambiguous_shared_name'
              when j.rows_matched > 1 then 'ambiguous_two_rows'
              when j.gst_conflict then 'gst_conflict'
              when j.gst_agrees or j.mobile_agrees then 'confirmed'
              else 'name_only' end as verdict,
         s.id is not null as name_shared,
         j.area as s_area, j.instr as s_instr, j.transport as s_transport
    from cust c
    left join judged j on j.id = c.id
    left join shared_name s on s.id = c.id
    left join erp_customer_profiles p on p.customer_id = c.id
),
shown as (
  select kind, '1 area' as field,
         case when saved_area is not null then 'saved'
              when verdict = 'confirmed' and s_area is not null then 'from sheet'
              when verdict = 'name_only' and s_area is not null then 'from sheet - unverified'
              when has_map then 'from map'
              else 'not recorded (' || verdict || ')' end as result
    from quality
  union all
  select kind, '2 transport',
         case when saved_transport is not null then 'saved'
              when verdict = 'confirmed' and s_transport is not null then 'from sheet'
              else 'not recorded (' || verdict || ')' end
    from quality
  union all
  select kind, '3 instructions',
         case when saved_instr is not null then 'saved'
              when verdict = 'confirmed' and s_instr is not null then 'from sheet'
              else 'not recorded (' || verdict || ')' end
    from quality
)
select '1 counts' as section, kind::text as kind, field as item, result as detail,
       null::text as customer_id, null::text as customer, null::text as city, count(*)::int as customers
  from shown
 group by kind, field, result
union all
select '2 review', kind::text, 'sheet match', verdict, id, name, city, 1
  from quality
 where verdict in ('ambiguous_shared_name', 'ambiguous_two_rows', 'gst_conflict', 'name_only')
union all
select '3 saved', kind::text, 'shared name',
       concat_ws(' + ', case when saved_transport is not null then 'transport' end,
                        case when saved_instr is not null then 'instructions' end),
       id, name, city, 1
  from quality
 where name_shared and (saved_transport is not null or saved_instr is not null)
union all
select '4 carrier', null, 'not on the Transporters list', p.transporter, null, null, null, count(*)::int
  from erp_customer_profiles p
 where nullif(trim(p.transporter), '') is not null
   and not exists (select 1 from erp_transporters t where lower(trim(t.name)) = lower(trim(p.transporter)))
 group by p.transporter
 order by 1, 2, 3, 4, 6;

rollback;
