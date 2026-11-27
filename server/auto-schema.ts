// Tabelas do HIAGO AUTO (migração v5 em db.ts). Separado de auto.ts para não criar import circular.
export const AUTO_SCHEMA = `
CREATE TABLE vehicles (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, plate TEXT, brand TEXT NOT NULL, model TEXT NOT NULL, version TEXT, year TEXT,
  price_cents INTEGER, km INTEGER, color TEXT, fuel TEXT, transmission TEXT, features TEXT NOT NULL DEFAULT '[]', description TEXT,
  status TEXT NOT NULL DEFAULT 'disponivel', media TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'manual', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, sold_at INTEGER);
CREATE UNIQUE INDEX vehicles_plate ON vehicles(tenant_id, plate) WHERE plate IS NOT NULL;
CREATE TABLE listings (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, vehicle_id TEXT NOT NULL, platform TEXT NOT NULL, want TEXT NOT NULL, status TEXT NOT NULL,
  external_id TEXT, url TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, UNIQUE (vehicle_id, platform));
CREATE TABLE listing_log (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, vehicle_id TEXT, platform TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL);
CREATE TABLE connectors (tenant_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, secret TEXT, config TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL, PRIMARY KEY (tenant_id, kind, key));
CREATE TABLE credit_requests (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, vehicle_id TEXT, buyer TEXT NOT NULL, label TEXT NOT NULL, amount_cents INTEGER, down_cents INTEGER,
  months INTEGER, status TEXT NOT NULL DEFAULT 'aberta', created_by TEXT, created_at INTEGER NOT NULL);
CREATE TABLE credit_quotes (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, request_id TEXT NOT NULL, bank TEXT NOT NULL, status TEXT NOT NULL, released_cents INTEGER,
  installment_cents INTEGER, months INTEGER, rate_month REAL, cet_year REAL, source TEXT, proof_media_id TEXT, note TEXT, at INTEGER NOT NULL, UNIQUE (request_id, bank));`;
