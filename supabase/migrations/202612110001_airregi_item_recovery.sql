-- Gross detail may arrive after the immutable receipt. Preserve the original
-- fingerprint, and bind the separately verified detail to that exact version.
begin;
alter table public.air_regi_connections
  add column history_gap_count integer not null default 0,
  add column last_gap_from timestamptz, add column last_gap_until timestamptz,
  add constraint air_regi_gap_valid check (
    (history_gap_count=0 and last_gap_from is null and last_gap_until is null) or
    (history_gap_count>0 and last_gap_from is not null and last_gap_until is not null and last_gap_from<last_gap_until));
alter table public.sales_transaction_items alter column tax_amount drop not null,
  add constraint sales_item_gross_only_tax check (
    (tax_amount is null) = coalesce(source_metadata @> '{"air_regi_gross_only":true}',false));
create table public.air_regi_item_versions (
  version_id uuid primary key references public.air_regi_transaction_versions(id),
  items jsonb not null check (jsonb_typeof(items)='array' and jsonb_array_length(items) between 1 and 500),
  received_at timestamptz not null default now()
);
alter table public.air_regi_item_versions enable row level security;
revoke all on public.air_regi_item_versions from public,anon,authenticated,service_role;

create or replace function public.rebuild_pos_financial_summaries(p_org uuid,p_store uuid)
returns void language plpgsql security definer set search_path=public as $$
begin
  delete from public.normalized_sales_summaries where organization_id=p_org and store_id=p_store;
  insert into public.normalized_sales_summaries(organization_id,store_id,summary_type,summary_date,summary_month,payment_method,transaction_count,gross_amount,discount_amount,tax_amount,net_amount,metadata)
    select p_org,p_store,g.kind,case when g.kind='daily' then g.label::date end,
      case when g.kind='monthly' then g.label end,case when g.kind='payment_method' then g.label end,
      count(*),sum(t.gross_amount),
      case when bool_or(t.discount_amount is null) then null else sum(t.discount_amount) end,
      case when bool_or(t.tax_amount is null) then null else sum(t.tax_amount) end,
      case when bool_or(t.net_amount is null) then null else sum(t.net_amount) end,
      jsonb_build_object('financial_details_unconfirmed_count',count(*) filter(where t.tax_amount is null))
    from public.sales_transactions t cross join lateral (values('daily',t.business_date::text),('monthly',to_char(t.business_date,'YYYY-MM')),('payment_method',coalesce(t.payment_method,'未設定'))) g(kind,label)
    where t.organization_id=p_org and t.store_id=p_store
      and coalesce(t.source_metadata->>'air_regi_state','')<>'void'
      and coalesce(t.source_metadata->>'square_pos_state','')<>'void'
    group by g.kind,g.label;
  insert into public.normalized_sales_summaries(organization_id,store_id,summary_type,item_name,category_name,transaction_count,quantity,gross_amount,discount_amount,tax_amount,net_amount)
    select p_org,p_store,'item',i.item_name,min(i.category_name),count(*),sum(i.quantity),sum(i.total_amount),sum(i.discount_amount),case when count(i.tax_amount)=count(*) then sum(i.tax_amount) end,
      case when count(i.tax_amount)=count(*) then sum(i.total_amount-i.tax_amount) end
    from public.sales_transaction_items i join public.sales_transactions t on t.id=i.sales_transaction_id and t.store_id=i.store_id and t.organization_id=i.organization_id
    where i.organization_id=p_org and i.store_id=p_store
      and coalesce(t.source_metadata->>'air_regi_state','')<>'void'
      and coalesce(t.source_metadata->>'square_pos_state','')<>'void' group by i.item_name;
end; $$;
revoke all on function public.rebuild_pos_financial_summaries(uuid,uuid) from public,anon,authenticated,service_role;

-- AI-assisted files do not carry a data_source_id. Protect both upload paths.
-- No automatic matching between a CSV row and a POS receipt. Require an
-- explicit cutover plan rather than silently counting both representations.
create or replace function public.guard_air_regi_import_cutover()
returns trigger language plpgsql security definer set search_path=public as $$
declare v_file boolean; v_air boolean;
begin
  if tg_table_name='air_regi_connections' then
    if tg_op='UPDATE' and new.encrypted_credentials is distinct from old.encrypted_credentials then
      -- Cursor signatures are credential-scoped. Keep the committed watermark,
      -- but safely re-read the unfinished window after a key rotation.
      new.cursor:=null;
    end if;
    if new.status<>'active' or new.encrypted_credentials is null then return new; end if;
    perform 1 from public.stores where id=new.store_id and organization_id=new.organization_id for update;
    if not found then raise exception 'store_mismatch'; end if;
    if exists(select 1 from public.sales_transactions t left join public.external_data_sources d on d.id=t.data_source_id and d.store_id=t.store_id
      where t.store_id=new.store_id and t.organization_id=new.organization_id and (d.connection_type='file_upload' or t.channel='unified_import')
        and t.business_date>=(now() at time zone 'Asia/Tokyo')::date-62) then
      raise exception 'air_regi_existing_sales_review_required';
    end if;
  else
    v_file:=coalesce(new.channel='unified_import',false) or exists(select 1 from public.external_data_sources d where d.id=new.data_source_id and d.connection_type='file_upload');
    v_air:=exists(select 1 from public.air_regi_connections c where c.data_source_id=new.data_source_id and c.store_id=new.store_id and c.organization_id=new.organization_id);
    if not v_file and not v_air then return new; end if;
    perform 1 from public.stores where id=new.store_id and organization_id=new.organization_id for update;
    if not found then raise exception 'store_mismatch'; end if;
    if v_air and exists(select 1 from public.sales_transactions t left join public.external_data_sources d on d.id=t.data_source_id and d.store_id=t.store_id
      where t.store_id=new.store_id and t.organization_id=new.organization_id and t.business_date=new.business_date and (d.connection_type='file_upload' or t.channel='unified_import')) then
      raise exception 'air_regi_existing_sales_review_required';
    end if;
    if v_file and ((new.business_date>=(now() at time zone 'Asia/Tokyo')::date-62 and exists(select 1 from public.air_regi_connections c
      where c.store_id=new.store_id and c.organization_id=new.organization_id and c.archived_at is null and c.status in ('active','error') and c.encrypted_credentials is not null))
      or exists(select 1 from public.sales_transactions t join public.air_regi_connections c on c.data_source_id=t.data_source_id
        where t.store_id=new.store_id and t.organization_id=new.organization_id and t.business_date=new.business_date)) then
      raise exception 'air_regi_existing_sales_review_required';
    end if;
  end if;
  return new;
end; $$;
revoke all on function public.guard_air_regi_import_cutover() from public,anon,authenticated;
drop trigger air_regi_sales_cutover on public.sales_transactions;
create trigger air_regi_sales_cutover before insert or update of data_source_id,business_date,store_id,organization_id,channel
  on public.sales_transactions for each row execute function public.guard_air_regi_import_cutover();

create or replace function public.apply_air_regi_page_v3(p_id uuid,p_lease uuid,p_external text,p_transactions jsonb,p_cursor text,p_watermark timestamptz,p_gap jsonb)
returns jsonb language plpgsql security definer set search_path=public,extensions as $$
declare
  c public.air_regi_connections; v public.air_regi_transaction_versions;
  receipts jsonb; result jsonb; t jsonb; lines jsonb; prior jsonb; sale_id uuid;
  multiplier integer; enriched integer:=0; gap_start timestamptz; gap_end timestamptz;
begin
  if jsonb_typeof(p_transactions) is distinct from 'array' or jsonb_array_length(p_transactions)>1000 then raise exception 'invalid_page'; end if;
  select coalesce(jsonb_agg(x - 'grossItems' order by n),'[]'::jsonb) into receipts
    from jsonb_array_elements(p_transactions) with ordinality as rows(x,n);
  -- v2 locks the connection and store and checks lease, consent, scope,
  -- revision, totals and checkpoint. All changes roll back on any error here.
  result:=public.apply_air_regi_page_v2(p_id,p_lease,p_external,receipts,p_cursor,p_watermark);
  select * into strict c from public.air_regi_connections where id=p_id;
  if p_gap is not null then
    if p_cursor is null or jsonb_typeof(p_gap) is distinct from 'object'
      or p_gap - array['from','until'] <> '{}'::jsonb
      or jsonb_typeof(p_gap->'from') is distinct from 'string' or jsonb_typeof(p_gap->'until') is distinct from 'string'
      then raise exception 'invalid_history_gap'; end if;
    gap_start:=(p_gap->>'from')::timestamptz; gap_end:=(p_gap->>'until')::timestamptz;
    if not isfinite(gap_start) or not isfinite(gap_end) or gap_start>=gap_end or gap_end>now()
      then raise exception 'invalid_history_gap'; end if;
    update public.air_regi_connections set history_gap_count=history_gap_count+1,last_gap_from=gap_start,last_gap_until=gap_end where id=p_id;
    insert into public.audit_logs(organization_id,store_id,actor_user_id,action_type,target_type,target_id,message,metadata)
      values(c.organization_id,c.store_id,c.authorized_by,'air_regi_history_gap','air_regi_connection',c.id,
        '取得期限を超えた更新期間があります。取得可能な期間の同期を続けます。',jsonb_build_object('from',gap_start,'until',gap_end));
  end if;
  for t in select x from jsonb_array_elements(p_transactions) x where x ? 'grossItems' loop
    if t->>'kind' not in ('sale','refund') or t->'items' is distinct from '[]'::jsonb
      or jsonb_typeof(t->'taxMinor') is distinct from 'number' or t->'discountMinor' is distinct from '0'::jsonb
      or t->'adjustmentMinor' is distinct from '0'::jsonb or jsonb_typeof(t->'grossItems') is distinct from 'array'
      or jsonb_array_length(t->'grossItems') not between 1 and 500 then raise exception 'invalid_gross_items'; end if;
    if exists (select 1 from jsonb_array_elements(t->'grossItems') i where
      jsonb_typeof(i) is distinct from 'object' or i - array['sourceItemId','name','category','quantity','unitPriceMinor','amountMinor'] <> '{}'::jsonb
      or jsonb_typeof(i->'sourceItemId') is distinct from 'string' or length(btrim(i->>'sourceItemId')) not between 1 and 160
      or jsonb_typeof(i->'name') is distinct from 'string' or length(btrim(i->>'name')) not between 1 and 300
      or not (i ? 'category') or jsonb_typeof(i->'category') not in ('string','null') or length(i->>'category')>150
      or jsonb_typeof(i->'quantity') is distinct from 'number' or (i->>'quantity') !~ '^[1-9][0-9]{0,3}$'
      or jsonb_typeof(i->'unitPriceMinor') is distinct from 'number' or (i->>'unitPriceMinor') !~ '^[0-9]{1,12}$'
      or jsonb_typeof(i->'amountMinor') is distinct from 'number' or (i->>'amountMinor') !~ '^[0-9]{1,12}$'
      or (i->>'quantity')::numeric*(i->>'unitPriceMinor')::numeric<>(i->>'amountMinor')::numeric)
      then raise exception 'invalid_gross_items'; end if;
    if (select count(distinct i->>'sourceItemId')<>count(*) or sum((i->>'amountMinor')::numeric)<>(t->>'amountMinor')::numeric
        from jsonb_array_elements(t->'grossItems') i) then raise exception 'invalid_gross_items'; end if;
    select * into strict v from public.air_regi_transaction_versions where connection_id=p_id and source_id=t->>'sourceId' order by revision_at desc limit 1;
    if v.revision_at>(t->>'revisionAt')::timestamptz then continue; end if;
    if v.revision_at<>(t->>'revisionAt')::timestamptz or v.canonical_payload is distinct from (t - 'grossItems')
      then raise exception 'conflicting_revision'; end if;
    select jsonb_agg(i order by (i->>'sourceItemId') collate "C") into lines from jsonb_array_elements(t->'grossItems') i;
    select items into prior from public.air_regi_item_versions where version_id=v.id;
    if found then
      if prior<>lines then raise exception 'conflicting_item_revision'; end if;
      continue;
    end if;
    select id into strict sale_id from public.sales_transactions
      where organization_id=c.organization_id and store_id=c.store_id and data_source_id=c.data_source_id
        and channel='air_regi' and external_transaction_id=t->>'sourceId'
        and source_row_hash='air_regi:'||c.id||':'||encode(digest(t->>'sourceId','sha256'),'hex') for update;
    if exists(select 1 from public.sales_transaction_items where sales_transaction_id=sale_id)
      then raise exception 'conflicting_existing_items'; end if;
    insert into public.air_regi_item_versions(version_id,items) values(v.id,lines);
    multiplier:=case t->>'kind' when 'refund' then -1 else 1 end;
    insert into public.sales_transaction_items(organization_id,store_id,sales_transaction_id,external_item_id,item_name,category_name,quantity,unit_price,total_amount,tax_amount,discount_amount,source_metadata)
      select c.organization_id,c.store_id,sale_id,i->>'sourceItemId',i->>'name',i->>'category',
        multiplier*(i->>'quantity')::integer,(i->>'unitPriceMinor')::numeric,multiplier*(i->>'amountMinor')::numeric,null,0,
        jsonb_build_object('air_regi_state',t->>'kind','air_regi_gross_only',true,'air_regi_version_id',v.id)
      from jsonb_array_elements(lines) i;
    enriched:=enriched+1;
  end loop;
  if enriched>0 then
    perform public.rebuild_pos_financial_summaries(c.organization_id,c.store_id);
    insert into public.audit_logs(organization_id,store_id,actor_user_id,action_type,target_type,target_id,message,metadata)
      values(c.organization_id,c.store_id,c.authorized_by,'air_regi_items_saved','air_regi_connection',c.id,
        '会計と照合済みの商品別税込金額を反映',jsonb_build_object('receipts',enriched));
  end if;
  return result||jsonb_build_object('itemized',enriched,'history_gap',p_gap is not null);
end; $$;
revoke all on function public.apply_air_regi_page_v3(uuid,uuid,text,jsonb,text,timestamptz,jsonb) from public,anon,authenticated;
grant execute on function public.apply_air_regi_page_v3(uuid,uuid,text,jsonb,text,timestamptz,jsonb) to service_role;
commit;
