-- Run after test-airregi-financial-staging.sql in the same disposable transaction.
do $$
declare org uuid:=gen_random_uuid(); shop uuid:=gen_random_uuid(); actor uuid:=gen_random_uuid(); c uuid;
  external_id text:='SYNTHETIC-'||gen_random_uuid(); result jsonb; receipt jsonb; enriched jsonb; lines jsonb;
  bad jsonb; gap jsonb:='{"from":"2020-01-01T00:00:00Z","until":"2020-01-02T00:00:00Z"}';
  checkpoint timestamptz:='2026-12-11T02:00:00Z';
begin
  assert not has_function_privilege('authenticated','public.apply_air_regi_page_v3(uuid,uuid,text,jsonb,text,timestamptz,jsonb)','EXECUTE');
  assert not has_function_privilege('anon','public.apply_air_regi_page_v3(uuid,uuid,text,jsonb,text,timestamptz,jsonb)','EXECUTE');
  assert has_function_privilege('service_role','public.apply_air_regi_page_v3(uuid,uuid,text,jsonb,text,timestamptz,jsonb)','EXECUTE');
  assert not has_table_privilege('authenticated','public.air_regi_item_versions','SELECT');
  insert into auth.users(id,email,role,aud) values(actor,'airregi-rollback-'||actor||'@example.invalid','authenticated','authenticated');
  insert into public.user_profiles(user_id,display_name,role,status) values(actor,'SYNTHETIC ROLLBACK','user','active')
    on conflict(user_id) do update set status='active',role='user';
  insert into public.organizations(id,name,status) values(org,'AIRREGI ROLLBACK ONLY','active');
  insert into public.stores(id,organization_id,name,industry_type_key,status) values(shop,org,'Airレジ架空検証・ロールバック専用','restaurant','active');
  insert into public.organization_members(organization_id,user_id,role_key,status) values(org,actor,'org_owner','active');
  -- The AI file path uses a channel without a data source. Test both directions.
  begin
    insert into public.sales_transactions(organization_id,store_id,transaction_date,business_date,channel,source_row_hash)
      values(org,shop,now(),(now() at time zone 'Asia/Tokyo')::date,'unified_import','pending-upload');
    perform public.save_air_regi_connection(actor,shop,external_id,'SYNTHETIC','v1.synthetic-not-a-secret','SYNTHETIC-v2',300);
    raise exception 'accepted overlapping connection';
  exception when raise_exception then assert sqlerrm='air_regi_existing_sales_review_required',sqlerrm; end;
  c:=public.save_air_regi_connection(actor,shop,external_id,'SYNTHETIC','v1.synthetic-not-a-secret','SYNTHETIC-v2',300);

  begin
    insert into public.sales_transactions(organization_id,store_id,transaction_date,business_date,channel,source_row_hash)
      values(org,shop,now(),(now() at time zone 'Asia/Tokyo')::date,'unified_import','later-upload');
    raise exception 'accepted overlapping AI file';
  exception when raise_exception then assert sqlerrm='air_regi_existing_sales_review_required',sqlerrm; end;
  receipt:=pg_temp.airregi_row('ticket','2026-12-11T01:58:00Z',2060)||'{"taxMinor":187,"businessDate":"2026-12-11","occurredAt":"2026-12-11T01:58:00Z"}';
  lines:='[{"sourceItemId":"a","name":"コーヒー","category":"飲料","quantity":1,"unitPriceMinor":380,"amountMinor":380},
    {"sourceItemId":"b","name":"トースト","category":null,"quantity":1,"unitPriceMinor":580,"amountMinor":580},
    {"sourceItemId":"c","name":"テスト商品","category":null,"quantity":1,"unitPriceMinor":1100,"amountMinor":1100}]';
  enriched:=receipt||jsonb_build_object('grossItems',lines);
  perform public.apply_air_regi_page_v2(c,pg_temp.airregi_lease(c),external_id,jsonb_build_array(receipt),'old',null);
  result:=public.apply_air_regi_page_v3(c,pg_temp.airregi_lease(c),external_id,jsonb_build_array(enriched),'past',null,gap);
  assert result->>'changed'='0' and result->>'itemized'='1';
  assert (select count(*)=1 and sum(gross_amount)=2060 and sum(tax_amount)=187 and sum(net_amount)=1873 from sales_transactions where store_id=shop);
  assert (select count(*)=3 and sum(quantity)=3 and sum(total_amount)=2060 and count(tax_amount)=0 from sales_transaction_items where store_id=shop);
  assert (select count(*)=3 and sum(gross_amount)=2060 and count(tax_amount)=0 and count(net_amount)=0 from normalized_sales_summaries where store_id=shop and summary_type='item');
  assert (select cursor='past' and watermark is null and history_gap_count=1 from air_regi_connections where id=c);
  assert (select count(*)=1 from audit_logs where store_id=shop and action_type='air_regi_history_gap');
  result:=public.apply_air_regi_page_v3(c,pg_temp.airregi_lease(c),external_id,
    jsonb_build_array(jsonb_set(enriched,'{grossItems}',jsonb_build_array(lines->2,lines->1,lines->0))),null,checkpoint,null);
  assert result->>'changed'='0' and result->>'itemized'='0';
  assert (select count(*)=3 from sales_transaction_items where store_id=shop);
  foreach bad in array array[
    jsonb_set(enriched,'{grossItems,0,quantity}','2'),jsonb_set(enriched,'{grossItems,0,sourceItemId}','"b"'),
    jsonb_set(enriched,'{grossItems,0,name}','"renamed"'),jsonb_set(enriched,'{grossItems,0,private}','"forbidden"'),
    jsonb_set(enriched,'{grossItems}',lines-2)] loop
    begin
      perform public.apply_air_regi_page_v3(c,pg_temp.airregi_lease(c),external_id,jsonb_build_array(
        pg_temp.airregi_row('must-rollback','2026-12-11T02:00:00Z',100),bad),'bad',checkpoint,gap);
      raise exception 'accepted invalid payload';
    exception when raise_exception then assert sqlerrm in ('invalid_gross_items','conflicting_item_revision'),sqlerrm; end;
    assert (select cursor is null and history_gap_count=1 and watermark=checkpoint from air_regi_connections where id=c);
    assert (select count(*)=1 from sales_transactions where store_id=shop);
  end loop;
  begin
    perform public.apply_air_regi_page_v3(c,pg_temp.airregi_lease(c),'wrong',jsonb_build_array(enriched),null,checkpoint,null);
    raise exception 'cross-store accepted';
  exception when raise_exception then assert sqlerrm='store_mismatch',sqlerrm; end;
  perform public.apply_air_regi_page_v3(c,pg_temp.airregi_lease(c),external_id,
    jsonb_build_array(enriched||'{"kind":"refund","sourceId":"return"}'),null,checkpoint,null);
  assert (select count(*)=6 and sum(quantity)=0 and sum(total_amount)=0 from sales_transaction_items where store_id=shop);
  perform public.apply_air_regi_page_v3(c,pg_temp.airregi_lease(c),external_id,jsonb_build_array(
    pg_temp.airregi_row('return','2026-12-11T02:01:00Z',0,false,'void'),
    pg_temp.airregi_row('ticket','2026-12-11T02:01:00Z',2020,true)),null,checkpoint,null);
  perform public.apply_air_regi_page_v3(c,pg_temp.airregi_lease(c),external_id,jsonb_build_array(enriched),null,checkpoint,null);
  assert not exists(select from sales_transaction_items where store_id=shop);
  assert not exists(select from normalized_sales_summaries where store_id=shop and summary_type='item');
  assert (select count(*)=2 from air_regi_item_versions i join air_regi_transaction_versions v on v.id=i.version_id where v.connection_id=c);
  assert (select count(*)=1 and sum(gross_amount)=2020 and count(tax_amount)=0 from normalized_sales_summaries where store_id=shop and summary_type='monthly');
  assert (select history_gap_count=1 and last_gap_from=(gap->>'from')::timestamptz and last_gap_until=(gap->>'until')::timestamptz from air_regi_connections where id=c);
end; $$;
select 'PASS: item enrichment, idempotency, tax isolation, stale revisions, tenant, refund, void, gap audit and atomic rollback' as result;
