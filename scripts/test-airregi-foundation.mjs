// Real TypeScript modules, synthetic values only; no provider/AI/email calls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import ts from 'typescript';
const require = createRequire(import.meta.url);
const cache = new Map();
let databaseReads = 0;
function load(file) {
  file = resolve(file);
  if (cache.has(file)) return cache.get(file);
  const mod = { exports: {} };
  cache.set(file, mod.exports);
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function('require', 'module', 'exports', code)(name => {
    if (name === 'server-only') return {};
    if (name === '@/lib/airregi/service') return load('lib/airregi/service.ts');
    if (name === '@/lib/supabase/admin') return { createSupabaseAdminClient() { databaseReads++; throw new Error('must not read database'); } };
    if (name === '@/lib/auth/server' || name === '@/lib/stores') return {};
    if (name.startsWith('.')) return load(resolve(dirname(file), `${name}.ts`));
    return require(name);
  }, mod, mod.exports);
  cache.set(file, mod.exports); return mod.exports;
}
const contracts = load('lib/airregi/contracts.ts');
const normalize = load('lib/airregi/normalize.ts');
const secrets = load('lib/airregi/secrets.ts');
const adapter = load('lib/airregi/adapter.ts');
const service = load('lib/airregi/service.ts');
const aiRules = load('lib/store-ai/context-rules.ts');
const aiKnowledge = load('lib/store-ai/knowledge.ts');
const sale = contracts.transactionSchema.parse({ sourceId:'order-1',revisionAt:'2026-10-14T09:00:00Z',occurredAt:'2026-10-13T23:00:00+09:00',businessDate:'2026-10-13',kind:'sale',amountMinor:1100,taxMinor:100,items:[{sourceItemId:'line-1',name:'架空定食',quantity:1,unitPriceMinor:1100,amountMinor:1100,taxMinor:100}] });
const financial = load('lib/pos/financial-details.ts');
const unknown = {...sale,amountMinor:0,taxMinor:null,discountMinor:null,items:[],detailsStatus:'unconfirmed',reviewReason:'provider_financial_details_unavailable'};
const unknownPage = {externalStoreId:'synthetic:store-1',transactions:[unknown],nextCursor:null,watermark:'2026-10-14T09:00:00Z'};
assert(contracts.pageSchema.safeParse(unknownPage).success);
assert.equal(contracts.transactionSchema.safeParse(unknown).success,false,'Square and the known-money schema must remain strict');
assert.deepEqual([normalize.projectAirRegiTransaction(unknown).tax_amount,normalize.projectAirRegiTransaction(unknown).net_amount,normalize.projectAirRegiTransaction(unknown).discount_amount],[null,null,null]);
assert.equal(normalize.projectAirRegiTransaction(unknown).gross_amount,0);
for(const bad of [{...unknown,taxMinor:0},{...unknown,items:sale.items},{...unknown,kind:'void'},{...unknown,detailsStatus:'confirmed'},{...unknown,amountMinor:-1}]) assert(!contracts.pageSchema.safeParse({...unknownPage,transactions:[bad]}).success);
assert.equal(financial.addKnownFinancialAmount(100,null),null);
assert.equal(financial.addKnownFinancialAmount(null,100),null);
assert.equal(financial.addKnownFinancialAmount(0,100),100);
assert.throws(()=>financial.requireKnownSalesTax([{tax_amount:null,net_amount:null}]),/確認待ち/);
financial.requireKnownSalesTax([{tax_amount:0,net_amount:0}]);
const page = { externalStoreId:'synthetic:store-1',transactions:[sale],nextCursor:null,watermark:'2026-10-14T09:00:00Z' };
const grossItems = [
  { sourceItemId:"b", name:"商品B", quantity:2, category:null, unitPriceMinor:350, amountMinor:700 },
  { sourceItemId:"a", name:"商品A", quantity:1, category:null, unitPriceMinor:400, amountMinor:400 }
];
const itemized = { ...sale, items:[], grossItems };
const gap = { from:'2026-07-01T00:00:00Z', until:'2026-08-01T00:00:00Z' };
const recovering = { ...page, watermark:null, nextCursor:'new', historyGap:gap, transactions:[itemized] };
const verified = normalize.validateAirRegiPage(recovering,page.externalStoreId,'old',null).transactions[0];
assert.deepEqual(verified.grossItems.map(i=>i.name),['商品A','商品B']);
assert(!contracts.transactionSchema.safeParse(itemized).success,'other POS protocols remain strict');
const refund = normalize.projectAirRegiTransaction({...verified,kind:'refund'});
assert.deepEqual(refund.items.map(i=>[i.quantity,i.total_amount,i.tax_amount]),[[-1,-400,null],[-2,-700,null]]);
assert.equal(refund.tax_amount,-100);
for(const bad of [{kind:'void'},{items:sale.items},{discountMinor:5},{taxMinor:2000},{adjustmentMinor:1},
  {grossItems:[]},{grossItems:[grossItems[0]]},{grossItems:[grossItems[0],{...grossItems[1],sourceItemId:'b'}]},
  {grossItems:[grossItems[0],{...grossItems[1],quantity:2}]},{grossItems:[grossItems[0],{...grossItems[1],taxMinor:0}]}]) {
  assert(!contracts.pageSchema.safeParse({...recovering,transactions:[{...itemized,...bad}]}).success);
}
assert(!contracts.pageSchema.safeParse({...recovering,nextCursor:null}).success);
assert(!contracts.pageSchema.safeParse({...recovering,historyGap:{...gap,from:gap.until}}).success);
assert.equal(normalize.projectAirRegiTransaction(sale).gross_amount,1100);
assert.equal(normalize.projectAirRegiTransaction({...sale,kind:'refund'}).gross_amount,-1100);
assert.equal(normalize.projectAirRegiTransaction({...sale,kind:'void'}).gross_amount,0);
assert.equal(normalize.projectAirRegiTransaction(sale).business_date,'2026-10-13','business day is not guessed from UTC');
assert.equal(normalize.validateAirRegiPage(page,page.externalStoreId,null,null).transactions.length,1);
for (const bad of [
  {...sale,businessDate:'2026-04-31'}, {...sale,amountMinor:1100.5}, {...sale,taxMinor:1101},
  {...sale,amountMinor:1200}, {...sale,items:[sale.items[0],sale.items[0]]},
  {...sale,items:[{...sale.items[0],quantity:0.00001}]}, {...sale,unapprovedData:'private'},
]) assert.equal(contracts.transactionSchema.safeParse(bad).success,false);
for (const [bad,cursor,watermark] of [
  [{...page,externalStoreId:'other'},null,null],
  [{...page,nextCursor:'same',watermark:null},'same',null],
  [{...page,watermark:null},null,page.watermark],
  [{...page,nextCursor:'next'},null,null],
  [{...page,transactions:[sale,sale]},null,null],
]) assert.throws(()=>normalize.validateAirRegiPage(bad,page.externalStoreId,cursor,watermark));
assert.equal(normalize.transactionFingerprint(sale),normalize.transactionFingerprint(contracts.transactionSchema.parse({...sale})));
assert.equal(normalize.transactionFingerprint(sale),normalize.transactionFingerprint(contracts.transactionSchema.parse({...sale,revisionAt:'2026-10-14T18:00:00+09:00'})),'timestamp representation must not create false conflicts');
assert.equal(normalize.validateAirRegiPage({...page,nextCursor:'next'},page.externalStoreId,'previous','2026-10-14T09:00:00+00:00').nextCursor,'next','equivalent DB/provider timestamps');
process.env.AIRREGI_TOKEN_ENCRYPTION_KEY='synthetic-only-32-character-test-key-not-a-real-secret';
const credentials={apiKey:'synthetic-key',apiToken:'synthetic-token'};
const cipher=secrets.encryptAirRegiCredentials(credentials,'org-1','11111111-1111-4111-8111-111111111111');
assert(!cipher.includes(credentials.apiKey));
assert.deepEqual(secrets.decryptAirRegiCredentials(cipher,'org-1','11111111-1111-4111-8111-111111111111'),credentials);
assert.throws(()=>secrets.decryptAirRegiCredentials(cipher,'org-2','11111111-1111-4111-8111-111111111111'));
assert.throws(()=>secrets.decryptAirRegiCredentials(cipher,'org-1','store-2'));
assert.throws(()=>secrets.decryptAirRegiCredentials(cipher.slice(0,-8)+'tampered','org-1','11111111-1111-4111-8111-111111111111'));
assert.equal(adapter.getAirRegiAdapter(),null);
assert.throws(()=>adapter.requireAirRegiAdapter());
assert.deepEqual(await service.runAirRegiSync(),{status:'awaiting_connection_setup',synced:0});
const cron=load('app/api/cron/airregi-sync/route.ts');
const trigger=(authorization='')=>cron.GET(new Request('https://example.test/api/cron/airregi-sync',{headers:{authorization}}));
const savedCronSecret=process.env.CRON_SECRET;
try {
  delete process.env.CRON_SECRET;
  assert.equal((await trigger('Bearer undefined')).status,401);
  process.env.CRON_SECRET='synthetic-scheduler-fixture';
  assert.equal((await trigger()).status,401);
  assert.equal((await trigger('Bearer synthetic-scheduler-fixturE')).status,401);
  const authorized=await trigger('Bearer synthetic-scheduler-fixture');
  assert.equal(authorized.status,200);
  assert.deepEqual(await authorized.json(),{status:'awaiting_connection_setup',synced:0});
} finally {
  if(savedCronSecret===undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET=savedCronSecret;
}
const cronConfig=JSON.parse(readFileSync('vercel.json','utf8')).crons;
assert.deepEqual(cronConfig.filter(job=>job.path==='/api/cron/airregi-sync'),[{path:'/api/cron/airregi-sync',schedule:'*/5 * * * *'}]);
console.log('PASS cron schedule, denied requests and authenticated disabled state');
assert.equal(databaseReads,0);
assert.equal(aiRules.salesFacts([{business_date:'2026-10-13',gross_amount:1100},{business_date:'2026-10-13',gross_amount:0,source_metadata:{air_regi_state:'void'}}]).count,1,'AI must not count cancelled receipts');
const uncertainFacts=aiRules.salesFacts([{business_date:'2026-10-13',gross_amount:1100,source_metadata:{financial_details_status:'unconfirmed'}}]);
assert.equal(uncertainFacts.total,1100); assert.equal(uncertainFacts.financialDetailsUnconfirmedCount,1);
assert.match(uncertainFacts.financialDetailsNote,/推測/);
assert.match(aiKnowledge.pageKnowledge({area:'settings',pathname:'/stores/synthetic/settings/integrations/airregi'}).guidance,/実接続・自動取込を利用できない/);
process.env.AIRREGI_TEST_STORE_IDS='11111111-1111-4111-8111-111111111111';
process.env.NEXT_PUBLIC_APP_URL='https://staging.aioboost.jp';
delete process.env.AIRREGI_PILOT_STORE_ID;
delete process.env.AIRREGI_PILOT_EXTERNAL_ID;
let storedCode, savedPage;
const db={rpc:async(name,args)=>{
  if(name==='claim_air_regi_sync') return {data:{id:'c',organization_id:'org-1',store_id:'11111111-1111-4111-8111-111111111111',external_store_id:page.externalStoreId,encrypted_credentials:cipher,lease_id:'lease',cursor:null,watermark:null,interval_seconds:60},error:null};
  if(name==='apply_air_regi_page_v3'){savedPage=args;return {data:{changed:0,itemized:1,has_more:true},error:null};}
  if(name==='fail_air_regi_sync'){storedCode=args.p_code;return {error:null};}
  throw new Error('Invalid data must not be applied');
}};
assert.equal((await service.syncAirRegiConnection(db,{specificationVersion:'synthetic-v1',minimumIntervalSeconds:60,readPage:async()=>({...page,externalStoreId:'wrong'})},'c')).status,'error');
assert.equal(storedCode,'store_mismatch');
await service.syncAirRegiConnection(db,{specificationVersion:'synthetic-v1',minimumIntervalSeconds:60,readPage:async()=>{throw new Error('contains synthetic-token');}},'c');
assert.equal(storedCode,'sync_failed');
assert.equal(savedPage,undefined);
const sync=await service.syncAirRegiConnection(db,{specificationVersion:'synthetic-v1',minimumIntervalSeconds:60,readPage:async()=>recovering},'c');
assert.equal(sync.itemized,1);
assert.deepEqual(savedPage.p_transactions,[verified]);
assert.equal(savedPage.p_watermark,null);
assert.equal(savedPage.p_cursor,'new');
assert.equal(Date.parse(savedPage.p_gap.until),Date.parse(gap.until));
const {readAirRegiBatch}=load('lib/airregi/history.ts');
const batchInput={externalStoreId:page.externalStoreId,cursor:'start',watermark:null,credentials:{apiKey:'fixture',apiToken:'fixture'}};
const empty=nextCursor=>({...page,transactions:[],nextCursor,watermark:null});
const noWait={now:()=>0,pause:async()=>{}};
let calls=[],checks=0;
const sequence=(...data)=>({readPage:async input=>{calls.push(input.cursor);return data.shift()}});
const recheck=async()=>{checks++};
const batch=await readAirRegiBatch(sequence(empty('a'),empty('b'),page),batchInput,recheck,noWait);
assert.deepEqual(calls,['start','a','b']);assert.equal(checks,2);
assert.equal(batch.pages,3);assert.equal(Date.parse(batch.page.watermark),Date.parse(page.watermark));
assert.equal((await readAirRegiBatch(sequence(empty('a')),batchInput,undefined,noWait)).pages,1);
assert.equal((await readAirRegiBatch(sequence({...empty('a'),historyGap:gap}),batchInput,recheck,noWait)).pages,1);
assert.equal((await readAirRegiBatch(sequence({...empty('a'),transactions:[sale]}),batchInput,recheck,noWait)).pages,1);
await assert.rejects(readAirRegiBatch(sequence(empty('a'),empty('start')),batchInput,recheck,noWait),/cursor_did_not_advance/);
await assert.rejects(readAirRegiBatch(sequence(empty('a'),{...page,externalStoreId:'wrong'}),batchInput,recheck,noWait),/store_mismatch/);
calls=[];await assert.rejects(readAirRegiBatch(sequence(empty('a'),page),batchInput,async()=>{throw Error('revoked')},noWait),/revoked/);
assert.deepEqual(calls,['start']);
let tick=0;const timed=await readAirRegiBatch(sequence(empty('a'),page),batchInput,recheck,{now:()=>tick,pause:async()=>{tick=110001}});
assert.equal(timed.page.nextCursor,'a');
const bounded=await readAirRegiBatch(sequence(...Array.from({length:37},(_,i)=>empty('c'+i))),batchInput,recheck,noWait);
assert.equal(bounded.pages,36);assert.equal(bounded.page.nextCursor,'c35');
console.log('PASS bounded scheduled catch-up, empty pages, lease loss, cursor cycle, gaps, receipts, elapsed budget, manual single page');
console.log('PASS Airレジ canonical validation, sale/refund/void, business date, cursor, reconciliation, tenant-bound encryption, disabled production adapter, sanitized errors');
