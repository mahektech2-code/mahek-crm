-- READ-ONLY. The lots, packing batches and order lines that gain a cost when
-- returned cans take their packing batch's cost. None of them has one today;
-- no lot that already has a cost is touched.
with recursive back as (
  -- can lots that exist only because goods came back: no filling record
  select distinct e.finished_good_id as fg, e.lot_code as lot
    from erp_fg_entries e
   where e.source_type = 'return'
     and not exists (select 1 from erp_fg_fills f where f.finished_good_id = e.finished_good_id and f.lot_code = e.lot_code)
),
chain as (
  select b.fg, b.lot, l.fg_lot_code as source, l.cans::float8 as cans
    from back b
    left join erp_pack_lines l on l.batch_no = b.lot and l.finished_good_id = b.fg
),
used as (
  select fg, lot from back
  union
  select u.fg, p.batch_no from used u join erp_pack_lines p on p.fg_lot_code = u.lot and p.finished_good_id = u.fg
)
select '1 returned lot' as what, c.lot as code,
       case when bool_and(c.source is null) then 'matches no batch: stays RATE MISSING'
            else 'cost from ' || string_agg(c.source || ' (' || c.cans || ' cans)', ', ' order by c.source) end as detail
  from chain c group by c.fg, c.lot
union all
select distinct '2 batch packed from it', p.batch_no, 'from ' || u.lot
  from used u join erp_pack_lines p on p.fg_lot_code = u.lot and p.finished_good_id = u.fg
union all
-- cans of a returned lot, or boxes of a batch packed from one. A box of the
-- ORIGINAL batch already had its cost and is not listed.
select '3 order line', 'order ' || o.order_no, b.lot_from || ' lot ' || b.lot_code || ', qty ' || b.quantity
  from erp_batch_codes b join erp_orders o on o.id = b.order_id
 where (b.lot_from = 'fg' and exists (select 1 from back k where k.lot = b.lot_code and k.fg = b.finished_good_id))
    or (b.lot_from = 'pack' and exists (select 1 from used u join erp_pack_lines p on p.fg_lot_code = u.lot and p.finished_good_id = u.fg where p.batch_no = b.lot_code))
 order by 1, 2;
