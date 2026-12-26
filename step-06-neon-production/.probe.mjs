import pg from "pg";

const client = new pg.Client({ connectionString: process.env.CONN, ssl: { rejectUnauthorized: false } });
await client.connect();

const q = async (label, text, params = []) => {
  try {
    const r = await client.query(text, params);
    console.log(label, JSON.stringify(r.rows));
  } catch (e) {
    console.log(label, "ERROR:", e.code, e.message);
  }
};

await q("who", "select current_user, current_database(), session_user");
await q("roles", "select rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication from pg_roles where rolname in ('neondb_owner','stockroom_connector','neon_superuser') order by rolname");
await q("schemas", "select nspname, pg_get_userbyid(nspowner) owner from pg_namespace where nspname in ('sales','staging','public')");
await q("schema privs", "select nspname, has_schema_privilege(current_user, nspname, 'USAGE') usage, has_schema_privilege(current_user, nspname, 'CREATE') create from pg_namespace where nspname in ('sales','staging','public')");
await q("tables", "select schemaname, tablename, tableowner, has_table_privilege(current_user, quote_ident(schemaname)||'.'||quote_ident(tablename), 'SELECT') sel, has_table_privilege(current_user, quote_ident(schemaname)||'.'||quote_ident(tablename), 'INSERT') ins, has_table_privilege(current_user, quote_ident(schemaname)||'.'||quote_ident(tablename), 'UPDATE') upd, has_table_privilege(current_user, quote_ident(schemaname)||'.'||quote_ident(tablename), 'DELETE') del, has_table_privilege(current_user, quote_ident(schemaname)||'.'||quote_ident(tablename), 'TRUNCATE') trunc from pg_tables where schemaname in ('sales','staging') order by 1,2");
await q("sequences", "select schemaname, sequencename, has_sequence_privilege(current_user, quote_ident(schemaname)||'.'||quote_ident(sequencename), 'USAGE') usage, has_sequence_privilege(current_user, quote_ident(schemaname)||'.'||quote_ident(sequencename), 'UPDATE') upd from pg_sequences where schemaname in ('sales','staging') order by 1,2");
await q("count orders", "select count(*)::int as c from sales.orders");
await q("try insert", "insert into sales.categories (org_id, name, description) values ('probe','Probe','Probe') returning category_id");
await q("try create table", "create table sales.probe_x (id int)");
await q("current settings", "select current_setting('app.tenant_id', true) as tenant, current_setting('app.tenant_id', true) is null as isnull");

await client.end();
