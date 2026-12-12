// Creates an isolated, disposable local PostgreSQL database. No environment
// files, provider connections or existing databases are read or modified.
import { mkdtempSync, readFileSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
const temporaryRoot = process.platform === "darwin" ? "/private/tmp" : tmpdir();
const prefix = `${temporaryRoot}/aiob-airregi-items-pg-`;
const root = mkdtempSync(prefix);
const data = `${root}/data`, socket = `${root}/socket`;
mkdirSync(socket);
function run(command, args, input) {
  const result = spawnSync(command, args, { input, encoding: "utf8", maxBuffer: 5_000_000 });
  if (result.status !== 0) throw new Error(`${command}: ${result.stderr || result.stdout || result.error}`);
  return result.stdout;
}
let started = false;
try {
  run("initdb", ["-D", data, "--username=aiob_fixture", "--auth=trust", "--encoding=UTF8", "--no-locale"]);
  run("pg_ctl", ["-D", data, "-l", `${root}/postgres.log`, "-o", `-h '' -k ${socket} -p 55477`, "-w", "start"]); started = true;
  const schema = readFileSync("database/schema.sql","utf8");
  const tables = schema.slice(schema.indexOf("create table if not exists public.sales_transactions ("),schema.indexOf("create table if not exists public.import_error_rows ("));
  assert(tables.includes("public.normalized_sales_summaries"));
  const migrations = [
    "202610140001_airregi_sync", "202610280001_airregi_connection_errors",
    "202610280002_airregi_import_cutover_guard", "202611020001_airregi_partial_financial_details",
    "202612110001_airregi_item_recovery"
  ].map(name => readFileSync("supabase/migrations/" + name + ".sql", "utf8")).join("\n");
  const sql = `
create role service_role; create role anon; create role authenticated;
create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
create table auth.users(id uuid primary key,banned_until timestamptz,email text,role text,aud text);
create table public.user_profiles(user_id uuid primary key,display_name text,role text,status text default 'active',archived_at timestamptz);
create table public.organizations(id uuid primary key,name text,status text default 'active',archived_at timestamptz);
create table public.stores(id uuid primary key,organization_id uuid,name text,industry_type_key text,status text default 'active',archived_at timestamptz);
create table public.organization_members(user_id uuid,organization_id uuid,role_key text,status text default 'active',archived_at timestamptz);
create table public.audit_logs(organization_id uuid,store_id uuid,actor_user_id uuid,action_type text,target_type text,target_id uuid,message text,metadata jsonb);
create table public.external_data_sources(id uuid primary key default gen_random_uuid(), organization_id uuid, store_id uuid, provider_key text,
  connection_type text,name text,status text,updated_at timestamptz,last_synced_at timestamptz);
create table public.data_import_jobs(id uuid primary key);
${tables}
${migrations}
begin;
set local plpgsql.check_asserts = on;
${readFileSync("scripts/test-airregi-financial-staging.sql","utf8")}
${readFileSync("scripts/test-airregi-items.sql","utf8")}
rollback;
`;
  console.log(run("psql", ["-X", "-v", "ON_ERROR_STOP=1", "-h", socket, "-p", "55477", "-U", "aiob_fixture", "-d", "postgres", "-f", "-"], sql));
} finally {
  if (started) run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
  assert(root.startsWith(prefix));
  rmSync(root,{recursive:true,force:true});
}
