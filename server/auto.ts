// HIAGO AUTO: estoque de veículos (cadastro único), integrador de anúncios, financiamentos e vitrine pública.
// Regras: nada de resultado inventado. Plataforma/banco sem acesso configurado fica "aguardando acesso".
// Dados do comprador cifrados (AES-256-GCM, server/security.ts); senhas de conectores cifradas e nunca devolvidas ao navegador.
import type { Express, Request, Response, NextFunction, RequestHandler } from 'express';
import { existsSync } from 'node:fs';
import { type DB, audit, id, j, now, pj, tx } from './db.ts';
import { encrypt, decrypt, randomToken } from './security.ts';

type H = (req: Request, res: Response, next: NextFunction) => unknown;
type Guards = { auth: RequestHandler; editor: RequestHandler; owner: RequestHandler; engineAuth: H; ah: (fn: (req: Request, res: Response) => unknown) => H };


// ───────── catálogos ─────────
export const PLATFORMS: { key: string; name: string; url?: string; builtin?: boolean; how?: string }[] = [
  { key: 'site', name: 'Site próprio (vitrine Hiago)', builtin: true },
  { key: 'webmotors', name: 'Webmotors', url: 'https://www.webmotors.com.br', how: 'Pedir ao gerente de conta Webmotors a chave de API do Cockpit (usuário com permissão de API) para integração de estoque.' },
  { key: 'napista', name: 'Na Pista', url: 'https://www.napista.com.br', how: 'Na Pista importa estoque por feed XML: envie o link XML abaixo ao suporte do Na Pista.' },
  { key: 'mobiauto', name: 'Mobiauto', url: 'https://www.mobiauto.com.br', how: 'Sem API pública: peça ao comercial da Mobiauto (faleconosco@mobiauto.com.br) a leitura do feed XML ou o acesso de integração.' },
  { key: 'icarros', name: 'iCarros', url: 'https://www.icarros.com.br', how: 'Sem API pública: no Portal Revenda do iCarros, peça ao suporte a leitura do feed XML ou o acesso de integração.' },
  { key: 'autoline', name: 'Autoline', url: 'https://www.autoline.com.br', how: 'Peça ao suporte da Autoline a leitura do feed XML ou o acesso de integração.' },
];
export const BANKS = [
  { key: 'bv', name: 'BV' }, { key: 'bradesco', name: 'Bradesco' }, { key: 'itau', name: 'Itaú' }, { key: 'pan', name: 'PAN' }, { key: 'santander', name: 'Santander' },
  { key: 'c6', name: 'C6' }, { key: 'volkswagen', name: 'Banco Volkswagen' }, { key: 'safra', name: 'Safra' }, { key: 'omni', name: 'Omni' }, { key: 'bbc', name: 'BBC' },
] as const;
const STATUS = ['disponivel', 'reservado', 'vendido'] as const;
export const CATS = ['Hatch', 'Sedã', 'SUV', 'Picape', 'Minivan', 'Utilitário', 'Moto'];
const QUOTE_STATUS = ['aguardando', 'em-analise', 'aprovado', 'recusado', 'pendencia', 'erro'] as const;

// Adaptadores reais por plataforma. Vazio de propósito: cada portal exige contrato/credencial de integrador e o
// mapeamento é feito com o acesso da loja. Sem adaptador, o anúncio fica "aguardando-acesso" (nunca finge publicação).
type Adapter = { publish(v: any, cfg: any, secret: any): Promise<{ externalId: string; url?: string }>; remove(externalId: string, cfg: any, secret: any): Promise<void> };
export const ADAPTERS: Record<string, Adapter | undefined> = {};

// ───────── utilidades (exportadas para teste) ─────────
const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : typeof v === 'number' ? String(v) : '');
export const normPlate = (p: unknown) => { const s = str(p, 12).toUpperCase().replace(/[^A-Z0-9]/g, ''); return /^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/.test(s) ? s : null; };
/** "R$ 109.900,00" | "109900" | "109.900" → centavos */
export function cents(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v * 100) : null;
  let s = str(v, 30).replace(/[^\d,.]/g, '');
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.'); else if (/\.\d{3}$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}
export const intOf = (v: unknown) => { const n = Number(str(v, 20).replace(/\D/g, '')); return Number.isFinite(n) && str(v, 20).replace(/\D/g, '') ? n : null; };
export const brl = (c: number | null | undefined) => (c == null ? '' : (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
export const title = (v: any) => [v.brand, v.model, v.version].filter(Boolean).join(' ') + (v.year ? ` ${v.year}` : '');

/** Cabeçalho da planilha exportada (Revenda Fácil ou outra) → campo do veículo. */
const HEADERS: [RegExp, string][] = [[/placa/, 'plate'], [/marca|fabricante/, 'brand'], [/^modelo$|modelo/, 'model'], [/vers/, 'version'], [/ano/, 'year'],
  [/pre[cç]o|valor.*venda|^valor/, 'price'], [/km|quilom/, 'km'], [/cor/, 'color'], [/carroc|categ|tipo/, 'category'], [/combust/, 'fuel'], [/c[aâ]mbio/, 'transmission'], [/opcion|acess|caracter/, 'features'], [/obs|descri/, 'description']];
export function mapHeaders(headers: string[]) {
  const n = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  const out: Record<number, string> = {};
  const used = new Set<string>();
  headers.forEach((h, i) => { const hit = HEADERS.find(([re, f]) => !used.has(f) && re.test(n(h))); if (hit) { out[i] = hit[1]; used.add(hit[1]); } });
  return out;
}
/** CSV/TSV/; simples com aspas. */
export function parseTable(text: string): string[][] {
  const first = text.split(/\r?\n/)[0] ?? '';
  const sep = [';', '\t', ','].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows: string[][] = []; let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; continue; }
    if (c === '"') q = true; else if (c === sep) { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x.trim())) rows.push(row); row = []; } else cell += c;
  }
  row.push(cell); if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

function vehicleFromInput(b: any) {
  const features = Array.isArray(b.features) ? b.features : str(b.features, 2000).split(/[,;\n]/);
  return { plate: normPlate(b.plate), category: CATS.includes(str(b.category, 20)) ? str(b.category, 20) : null, brand: str(b.brand, 40), model: str(b.model, 60), version: str(b.version, 80) || null, year: str(b.year, 15) || null,
    price_cents: cents(b.price), km: intOf(b.km), color: str(b.color, 30) || null, fuel: str(b.fuel, 30) || null, transmission: str(b.transmission, 30) || null,
    features: j(features.map((f: unknown) => str(f, 60)).filter(Boolean).slice(0, 40)), description: str(b.description, 4000) || null };
}
const vehicleJson = (v: any, listings: any[] = []) => v && ({ id: v.id, plate: v.plate, category: v.category, brand: v.brand, model: v.model, version: v.version, year: v.year, price: v.price_cents, km: v.km,
  color: v.color, fuel: v.fuel, transmission: v.transmission, features: pj(v.features, []), description: v.description, status: v.status, media: pj<string[]>(v.media, []),
  source: v.source, title: title(v), createdAt: v.created_at, updatedAt: v.updated_at, soldAt: v.sold_at,
  listings: listings.map((l) => ({ platform: l.platform, want: l.want, status: l.status, url: l.url, error: l.error, attempts: l.attempts, updatedAt: l.updated_at })) });

const logL = (db: DB, t: string, vid: string | null, platform: string, action: string, status: string, detail?: string) =>
  db.prepare('INSERT INTO listing_log (id, tenant_id, vehicle_id, platform, action, status, detail, at) VALUES (?,?,?,?,?,?,?,?)').run(id(), t, vid, platform, action, status, detail ?? null, now());

function conn(db: DB, t: string, kind: string, key: string) {
  const r = db.prepare('SELECT * FROM connectors WHERE tenant_id = ? AND kind = ? AND key = ?').get(t, kind, key) as any;
  return r ? { enabled: Boolean(r.enabled), config: pj<any>(r.config, {}), secret: r.secret ? pj<any>(decrypt(r.secret), {}) : null, hasSecret: Boolean(r.secret), updatedAt: r.updated_at } : null;
}
function feedToken(db: DB, t: string) {
  const c = conn(db, t, 'feed', 'token');
  if (c?.config.token) return c.config.token as string;
  const tok = randomToken(18);
  db.prepare('INSERT OR REPLACE INTO connectors (tenant_id, kind, key, enabled, config, updated_at) VALUES (?,?,?,?,?,?)').run(t, 'feed', 'token', 1, j({ token: tok }), now());
  return tok;
}

/** Marca a mídia do veículo para o Digital Experience (nome, preço e vínculo): Stories/Reels/templates já vêm preenchidos. */
function tagMedia(db: DB, t: string, v: any) {
  const ids = pj<string[]>(v.media, []);
  const unit = (db.prepare('SELECT id FROM units WHERE tenant_id = ? ORDER BY name LIMIT 1').get(t) as any)?.id ?? null;
  for (const mid of ids) {
    const m = db.prepare('SELECT tags FROM media WHERE id = ? AND tenant_id = ?').get(mid, t) as any;
    if (!m) continue;
    const tags = pj<string[]>(m.tags, []).filter((x) => !/^(preco:|veiculo:|vendido$)/.test(x));
    tags.push(`veiculo:${v.id}`);
    if (v.price_cents) tags.push(`preco:${brl(v.price_cents)}`);
    if (v.status === 'vendido') tags.push('vendido');
    db.prepare("UPDATE media SET product = ?, category = 'estoque', unit_id = COALESCE(unit_id, ?), tags = ? WHERE id = ? AND tenant_id = ?").run(title(v).slice(0, 120), unit, j(tags), mid, t);
  }
}

/** Liga/desliga os anúncios conforme a situação: disponível/reservado → publicar; vendido → retirar de todas. */
export function syncListings(db: DB, t: string, vid: string) {
  const v = db.prepare('SELECT * FROM vehicles WHERE id = ? AND tenant_id = ?').get(vid, t) as any;
  if (!v) return;
  const want = v.status === 'vendido' ? 'removido' : 'publicado';
  for (const p of PLATFORMS) {
    if (!p.builtin && !conn(db, t, 'anuncio', p.key)?.enabled) {
      const ex = db.prepare('SELECT id FROM listings WHERE vehicle_id = ? AND platform = ?').get(vid, p.key) as any;
      if (!ex) continue; // plataforma não ligada e nunca anunciada: nada a fazer
    }
    db.prepare(`INSERT INTO listings (id, tenant_id, vehicle_id, platform, want, status, updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT (vehicle_id, platform) DO UPDATE SET want = excluded.want, status = CASE WHEN listings.status = excluded.want THEN listings.status ELSE 'pendente' END, attempts = 0, next_at = 0, updated_at = excluded.updated_at`)
      .run(id(), t, vid, p.key, want, 'pendente', now());
  }
}

/** Fila de anúncios: roda no agendador (server/index.ts). Novas tentativas com espera crescente, no máximo 5. */
export async function processListings(db: DB, limit = 20) {
  const due = db.prepare("SELECT l.*, v.status AS vstatus FROM listings l JOIN vehicles v ON v.id = l.vehicle_id WHERE l.status IN ('pendente','erro') AND l.next_at <= ? AND l.attempts < 5 LIMIT ?").all(now(), limit) as any[];
  for (const l of due) {
    const set = (status: string, extra: { external_id?: string | null; url?: string | null; error?: string | null } = {}, retry = false) => {
      const attempts = l.attempts + (retry ? 1 : 0);
      db.prepare('UPDATE listings SET status = ?, external_id = COALESCE(?, external_id), url = ?, error = ?, attempts = ?, next_at = ?, updated_at = ? WHERE id = ?')
        .run(status, extra.external_id ?? null, extra.url ?? null, extra.error ?? null, attempts, retry ? now() + Math.min(6 * 3_600_000, 60_000 * 2 ** attempts) : 0, now(), l.id);
    };
    const action = l.want === 'removido' ? 'retirar' : 'publicar';
    if (l.platform === 'site') { // vitrine própria lê o estoque direto: confirmação imediata
      set(l.want, { url: l.want === 'publicado' ? `/loja/carro/${l.vehicle_id}` : null });
      logL(db, l.tenant_id, l.vehicle_id, 'site', action, 'ok');
      continue;
    }
    const c = conn(db, l.tenant_id, 'anuncio', l.platform);
    const ad = ADAPTERS[l.platform];
    if (!c?.hasSecret || !ad) {
      const why = !c?.hasSecret ? 'Conta da plataforma não conectada.' : 'Conector desta plataforma ainda não foi mapeado com o acesso da loja. O feed de estoque já pode ser enviado ao suporte da plataforma.';
      set('aguardando-acesso', { error: why });
      logL(db, l.tenant_id, l.vehicle_id, l.platform, action, 'aguardando-acesso', why);
      continue;
    }
    try {
      const v = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(l.vehicle_id) as any;
      if (l.want === 'publicado') {
        const dup = db.prepare("SELECT 1 FROM listings l2 JOIN vehicles v2 ON v2.id = l2.vehicle_id WHERE l2.platform = ? AND l2.status = 'publicado' AND v2.plate = ? AND v2.id != ? AND v2.tenant_id = ?").get(l.platform, v.plate, v.id, l.tenant_id);
        if (dup) { set('erro', { error: 'Anúncio duplicado: já existe outro anúncio publicado com esta placa.' }); logL(db, l.tenant_id, l.vehicle_id, l.platform, action, 'duplicado'); continue; }
        const r = await ad.publish(v, c.config, c.secret);
        set('publicado', { external_id: r.externalId, url: r.url ?? null });
      } else {
        if (l.external_id) await ad.remove(l.external_id, c.config, c.secret);
        set('removido');
      }
      logL(db, l.tenant_id, l.vehicle_id, l.platform, action, 'ok');
    } catch (e) {
      set('erro', { error: (e as Error).message.slice(0, 300) }, true);
      logL(db, l.tenant_id, l.vehicle_id, l.platform, action, 'erro', (e as Error).message.slice(0, 300));
    }
  }
  return due.length;
}

// ───────── vitrine pública (site próprio) e feed ─────────
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
function vitrine(db: DB, t: string, store: any, one?: any) {
  const list = one ? [one] : (db.prepare("SELECT * FROM vehicles WHERE tenant_id = ? AND status != 'vendido' ORDER BY updated_at DESC").all(t) as any[]);
  const wa = String(store?.phone ?? '').replace(/\D/g, '');
  const card = (v: any) => {
    const m = pj<string[]>(v.media, []);
    const img = (i: number) => `/loja/foto/${v.id}/${i}`;
    const msg = encodeURIComponent(`Olá! Tenho interesse no ${title(v)}${v.plate ? '' : ''}.`);
    return `<article class="c">${m.length ? `<a href="/loja/carro/${v.id}"><img loading="lazy" src="${img(0)}" alt="${esc(title(v))}"></a>` : '<div class="ph">Foto em breve</div>'}
      <div class="b"><h2><a href="/loja/carro/${v.id}">${esc(title(v))}</a></h2>
      <p class="d">${[v.km != null ? `${v.km.toLocaleString('pt-BR')} km` : '', v.color, v.transmission, v.fuel].filter(Boolean).map(esc).join(' · ')}</p>
      ${v.status === 'reservado' ? '<span class="r">RESERVADO</span>' : v.price_cents ? `<p class="p">${brl(v.price_cents)}</p>` : '<p class="p">Consulte</p>'}
      ${one ? `${m.slice(1).map((_, i) => `<img loading="lazy" src="${img(i + 1)}" alt="">`).join('')}${pj<string[]>(v.features, []).length ? `<ul>${pj<string[]>(v.features, []).map((f) => `<li>✔ ${esc(f)}</li>`).join('')}</ul>` : ''}${v.description ? `<p>${esc(v.description)}</p>` : ''}` : ''}
      ${wa ? `<a class="w" href="https://wa.me/55${wa}?text=${msg}">Chamar no WhatsApp</a>` : ''}</div></article>`;
  };
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(one ? title(one) + ' · ' : '')}Estoque · ${esc(store?.name ?? 'Loja')}</title>
<style>@font-face{font-family:M;src:url(/fonts/montserrat.ttf)}*{box-sizing:border-box}body{margin:0;font-family:M,system-ui,sans-serif;background:#F1F5F9;color:#0F172A}
header{background:#fff;border-bottom:6px solid #E02424;padding:14px 16px;display:flex;align-items:center;gap:14px;justify-content:space-between}header img{height:46px}header b{color:#1E40AF;font-weight:800}
main{max-width:1100px;margin:0 auto;padding:18px 16px;display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px}${one ? 'main{grid-template-columns:1fr;max-width:760px}' : ''}
.c{background:#fff;border-radius:18px;overflow:hidden;box-shadow:0 10px 30px -18px rgba(15,23,42,.5)}.c img{width:100%;display:block;aspect-ratio:4/3;object-fit:cover}.ph{aspect-ratio:4/3;display:grid;place-items:center;background:#E2E8F0;color:#64748B}
.b{padding:14px}h2{margin:0 0 6px;font-size:18px;text-transform:uppercase}h2 a{color:inherit;text-decoration:none}.d{margin:0;color:#475569;font-size:13px}.p{margin:10px 0 0;font-size:22px;font-weight:900;color:#E02424}
.r{display:inline-block;margin-top:10px;background:#1E40AF;color:#fff;padding:4px 10px;border-radius:8px;font-weight:800;font-size:12px}.w{display:block;margin-top:12px;text-align:center;background:#16A34A;color:#fff;padding:12px;border-radius:12px;font-weight:800;text-decoration:none}
ul{padding-left:4px;list-style:none}footer{text-align:center;padding:24px;color:#64748B;font-size:12px}</style></head>
<body><header><a href="/loja"><img src="/hiago-logo.png" alt="${esc(store?.name ?? '')}"></a><b>${esc(store?.city ?? '')}${store?.state ? ' - ' + esc(store.state) : ''}</b></header>
<main>${list.length ? list.map(card).join('') : '<p>Estoque sendo atualizado. Chame no WhatsApp.</p>'}</main><footer>${esc(store?.name ?? '')} · Aceitamos financiamento</footer></body></html>`;
}

export function mountAuto(app: Express, db: DB, g: Guards) {
  const { auth, editor, owner, ah } = g;
  const T = (req: Request) => req.me!.tenant_id;
  const vOf = (req: Request, vid: unknown) => db.prepare('SELECT * FROM vehicles WHERE id = ? AND tenant_id = ?').get(String(vid ?? ''), T(req)) as any;
  const ownMedia = (t: string, ids: unknown) => (Array.isArray(ids) ? ids : []).map(String).filter((m) => db.prepare('SELECT 1 FROM media WHERE id = ? AND tenant_id = ?').get(m, t)).slice(0, 40);
  const lst = (vid: string) => db.prepare('SELECT * FROM listings WHERE vehicle_id = ?').all(vid) as any[];

  // ───── estoque ─────
  app.get('/api/auto/vehicles', auth, (req, res) => {
    const where = ['tenant_id = ?'], args: any[] = [T(req)];
    if (STATUS.includes(req.query.status as any)) { where.push('status = ?'); args.push(String(req.query.status)); }
    if (req.query.q) { const s = `%${String(req.query.q).slice(0, 60)}%`; where.push('(plate LIKE ? OR brand LIKE ? OR model LIKE ? OR version LIKE ? OR year LIKE ? OR color LIKE ?)'); args.push(s, s, s, s, s, s); }
    const rows = db.prepare(`SELECT * FROM vehicles WHERE ${where.join(' AND ')} ORDER BY CASE status WHEN 'disponivel' THEN 0 WHEN 'reservado' THEN 1 ELSE 2 END, updated_at DESC LIMIT 500`).all(...args) as any[];
    res.json(rows.map((v) => vehicleJson(v, lst(v.id))));
  });
  app.get('/api/auto/vehicles/:id', auth, (req, res) => {
    const v = vOf(req, req.params.id);
    if (!v) return res.status(404).json({ error: 'Veículo não encontrado.' });
    res.json({ ...vehicleJson(v, lst(v.id)), log: db.prepare('SELECT platform, action, status, detail, at FROM listing_log WHERE vehicle_id = ? ORDER BY at DESC LIMIT 50').all(v.id) });
  });
  const save = (req: Request, res: Response, existing: any) => {
    const f = vehicleFromInput(req.body ?? {});
    if (!f.brand || !f.model) return res.status(400).json({ error: 'Informe marca e modelo.' });
    if (req.body?.plate && !f.plate) return res.status(400).json({ error: 'Placa inválida (use AAA1234 ou AAA1A23).' });
    if (f.plate) { const d = db.prepare('SELECT id FROM vehicles WHERE tenant_id = ? AND plate = ? AND id != ?').get(T(req), f.plate, existing?.id ?? '') as any; if (d) return res.status(409).json({ error: 'Já existe um veículo com esta placa no estoque.', id: d.id }); }
    const status = STATUS.includes(req.body?.status) ? req.body.status : existing?.status ?? 'disponivel';
    const media = req.body?.media !== undefined ? j(ownMedia(T(req), req.body.media)) : existing?.media ?? '[]';
    const vid = existing?.id ?? id();
    tx(db, () => {
      if (existing) db.prepare(`UPDATE vehicles SET category=?, plate=?, brand=?, model=?, version=?, year=?, price_cents=?, km=?, color=?, fuel=?, transmission=?, features=?, description=?, status=?, media=?, updated_at=?, sold_at=? WHERE id=?`)
        .run(f.category, f.plate, f.brand, f.model, f.version, f.year, f.price_cents, f.km, f.color, f.fuel, f.transmission, f.features, f.description, status, media, now(), status === 'vendido' ? existing.sold_at ?? now() : null, vid);
      else db.prepare(`INSERT INTO vehicles (id, tenant_id, category, plate, brand, model, version, year, price_cents, km, color, fuel, transmission, features, description, status, media, source, created_at, updated_at, sold_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(vid, T(req), f.category, f.plate, f.brand, f.model, f.version, f.year, f.price_cents, f.km, f.color, f.fuel, f.transmission, f.features, f.description, status, media, 'manual', now(), now(), status === 'vendido' ? now() : null);
      const v = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vid);
      tagMedia(db, T(req), v);
      syncListings(db, T(req), vid);
    });
    audit(db, T(req), req.me!.id, existing ? 'veiculo.editar' : 'veiculo.criar', { id: vid, status });
    res.json(vehicleJson(db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vid), lst(vid)));
  };
  app.post('/api/auto/vehicles', editor, (req, res) => save(req, res, null));
  app.put('/api/auto/vehicles/:id', editor, (req, res) => { const v = vOf(req, req.params.id); if (!v) return res.status(404).json({ error: 'Veículo não encontrado.' }); save(req, res, v); });
  app.post('/api/auto/vehicles/:id/status', editor, (req, res) => {
    const v = vOf(req, req.params.id);
    if (!v || !STATUS.includes(req.body?.status)) return res.status(400).json({ error: 'Situação inválida.' });
    db.prepare('UPDATE vehicles SET status = ?, updated_at = ?, sold_at = ? WHERE id = ?').run(req.body.status, now(), req.body.status === 'vendido' ? now() : null, v.id);
    tagMedia(db, T(req), { ...v, status: req.body.status });
    syncListings(db, T(req), v.id);
    audit(db, T(req), req.me!.id, 'veiculo.situacao', { id: v.id, status: req.body.status });
    res.json(vehicleJson(vOf(req, v.id), lst(v.id)));
  });
  app.delete('/api/auto/vehicles/:id', owner, (req, res) => {
    const v = vOf(req, req.params.id);
    if (!v) return res.status(404).json({ error: 'Veículo não encontrado.' });
    if (db.prepare("SELECT 1 FROM listings WHERE vehicle_id = ? AND status = 'publicado' AND platform != 'site'").get(v.id)) return res.status(409).json({ error: 'Há anúncios publicados: marque como vendido para retirá-los antes de excluir.' });
    tx(db, () => { db.prepare('DELETE FROM listings WHERE vehicle_id = ?').run(v.id); db.prepare('DELETE FROM vehicles WHERE id = ?').run(v.id); });
    audit(db, T(req), req.me!.id, 'veiculo.excluir', { id: v.id });
    res.json({ ok: true });
  });
  /** Importação de planilha exportada (Revenda Fácil ou outra): upsert pela placa. dry=true só mostra a prévia. */
  app.post('/api/auto/import', editor, (req, res) => {
    const rows = parseTable(str(req.body?.text, 5_000_000));
    if (rows.length < 2) return res.status(400).json({ error: 'Planilha vazia. Exporte o estoque em CSV (Excel: Salvar como CSV).' });
    const map = mapHeaders(rows[0]);
    if (!Object.values(map).includes('model')) return res.status(400).json({ error: 'Não achei a coluna Modelo na planilha.', headers: rows[0] });
    const items = rows.slice(1).map((r) => { const o: any = {}; Object.entries(map).forEach(([i, f]) => (o[f] = r[Number(i)])); return o; }).filter((o) => str(o.model));
    if (req.body?.dry) return res.json({ map: Object.fromEntries(Object.entries(map).map(([i, f]) => [rows[0][Number(i)], f])), total: items.length, sample: items.slice(0, 5) });
    let novos = 0, atualizados = 0, ignorados = 0;
    tx(db, () => {
      for (const o of items) {
        const f = vehicleFromInput({ ...o, brand: o.brand || str(o.model).split(' ')[0] });
        if (!f.model) { ignorados++; continue; }
        const ex = f.plate ? db.prepare('SELECT * FROM vehicles WHERE tenant_id = ? AND plate = ?').get(T(req), f.plate) as any : null;
        if (ex) { db.prepare('UPDATE vehicles SET category=COALESCE(?, category), brand=?, model=?, version=COALESCE(?, version), year=COALESCE(?, year), price_cents=COALESCE(?, price_cents), km=COALESCE(?, km), color=COALESCE(?, color), updated_at=? WHERE id=?').run(f.category, f.brand, f.model, f.version, f.year, f.price_cents, f.km, f.color, now(), ex.id); atualizados++; syncListings(db, T(req), ex.id); continue; }
        const vid = id();
        db.prepare(`INSERT INTO vehicles (id, tenant_id, category, plate, brand, model, version, year, price_cents, km, color, fuel, transmission, features, description, status, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(vid, T(req), f.category, f.plate, f.brand, f.model, f.version, f.year, f.price_cents, f.km, f.color, f.fuel, f.transmission, f.features, f.description, 'disponivel', 'importado', now(), now());
        syncListings(db, T(req), vid); novos++;
      }
    });
    audit(db, T(req), req.me!.id, 'veiculo.importar', { novos, atualizados, ignorados });
    res.json({ novos, atualizados, ignorados });
  });

  // ───── anúncios ─────
  app.get('/api/auto/listings', auth, (req, res) => {
    const t = T(req), tok = feedToken(db, t), base = process.env.APP_URL ?? '';
    res.json({
      platforms: PLATFORMS.map((p) => { const c = conn(db, t, 'anuncio', p.key); return { ...p, enabled: (p as any).builtin || Boolean(c?.enabled), connected: (p as any).builtin || Boolean(c?.hasSecret), adapter: (p as any).builtin || Boolean(ADAPTERS[p.key]), config: c?.config ?? {},
        counts: Object.fromEntries((db.prepare('SELECT status, COUNT(*) n FROM listings WHERE tenant_id = ? AND platform = ? GROUP BY status').all(t, p.key) as any[]).map((r) => [r.status, r.n])) }; }),
      feed: { json: `${base}/loja/feed/${tok}/estoque.json`, xml: `${base}/loja/feed/${tok}/estoque.xml`, site: `${base}/loja` },
      log: db.prepare('SELECT l.platform, l.action, l.status, l.detail, l.at, v.brand, v.model, v.year FROM listing_log l LEFT JOIN vehicles v ON v.id = l.vehicle_id WHERE l.tenant_id = ? ORDER BY l.at DESC LIMIT 60').all(t),
    });
  });
  app.post('/api/auto/listings/retry', editor, ah(async (req, res) => {
    db.prepare("UPDATE listings SET status = 'pendente', attempts = 0, next_at = 0, updated_at = ? WHERE tenant_id = ? AND status IN ('erro','aguardando-acesso')").run(now(), T(req));
    res.json({ processed: await processListings(db, 200) });
  }));

  // ───── conexões (plataformas e bancos): segredo cifrado, nunca devolvido ─────
  app.get('/api/auto/connectors', auth, (req, res) => {
    const t = T(req);
    const row = (kind: string, p: any) => { const c = conn(db, t, kind, p.key); return { kind, key: p.key, name: p.name, url: p.url ?? c?.config.portal ?? null, builtin: Boolean(p.builtin), enabled: Boolean(p.builtin || c?.enabled), hasSecret: Boolean(c?.hasSecret), config: c?.config ?? {}, updatedAt: c?.updatedAt ?? null }; };
    res.json({ anuncio: PLATFORMS.map((p) => row('anuncio', p)), banco: BANKS.map((b) => row('banco', b)),
      motor: (db.prepare("SELECT COUNT(*) n FROM engines WHERE tenant_id = ? AND last_seen > ? AND revoked_at IS NULL").get(t, now() - 120_000) as any)?.n > 0,
      instagram: (db.prepare("SELECT COUNT(*) n FROM ig_accounts WHERE tenant_id = ? AND status = 'conectado'").get(t) as any)?.n > 0 });
  });
  app.post('/api/auto/connectors/:kind/:key', owner, (req, res) => {
    const kind = String(req.params.kind), key = String(req.params.key);
    const known = kind === 'anuncio' ? PLATFORMS.some((p) => p.key === key && !(p as any).builtin) : kind === 'banco' ? BANKS.some((b) => b.key === key) : false;
    if (!known) return res.status(400).json({ error: 'Conexão inválida.' });
    const b = req.body ?? {};
    const prev = conn(db, T(req), kind, key);
    const config = { ...(prev?.config ?? {}), ...(b.portal !== undefined ? { portal: /^https:\/\/\S+$/.test(str(b.portal, 300)) ? str(b.portal, 300) : '' } : {}), ...(b.user !== undefined ? { user: str(b.user, 120) } : {}), ...(b.note !== undefined ? { note: str(b.note, 300) } : {}) };
    const secret = b.password ? encrypt(j({ password: str(b.password, 300), user: config.user ?? '' })) : b.clear ? null : undefined;
    db.prepare(`INSERT INTO connectors (tenant_id, kind, key, enabled, secret, config, updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT (tenant_id, kind, key) DO UPDATE SET enabled = excluded.enabled, config = excluded.config, updated_at = excluded.updated_at${secret !== undefined ? ', secret = excluded.secret' : ''}`)
      .run(T(req), kind, key, b.enabled === false ? 0 : 1, secret ?? null, j(config), now());
    audit(db, T(req), req.me!.id, 'conexao.salvar', { kind, key, senha: Boolean(b.password) });
    if (kind === 'anuncio') for (const v of db.prepare('SELECT id FROM vehicles WHERE tenant_id = ?').all(T(req)) as any[]) syncListings(db, T(req), v.id);
    res.json({ ok: true });
  });

  // ───── financiamentos ─────
  const mask = (cpf: string) => (cpf ? `***.${cpf.replace(/\D/g, '').slice(3, 6)}.***-**` : '');
  app.get('/api/auto/credit', auth, (req, res) => {
    const rows = db.prepare('SELECT r.*, v.brand, v.model, v.year FROM credit_requests r LEFT JOIN vehicles v ON v.id = r.vehicle_id WHERE r.tenant_id = ? ORDER BY r.created_at DESC LIMIT 200').all(T(req)) as any[];
    res.json(rows.map((r) => ({ id: r.id, label: r.label, vehicle: r.brand ? title(r) : null, amount: r.amount_cents, down: r.down_cents, months: r.months, status: r.status, createdAt: r.created_at,
      quotes: db.prepare("SELECT bank, status FROM credit_quotes WHERE request_id = ?").all(r.id) })));
  });
  app.post('/api/auto/credit', editor, (req, res) => {
    const b = req.body ?? {};
    const buyer = { name: str(b.name, 120), cpf: str(b.cpf, 14).replace(/\D/g, ''), birth: str(b.birth, 10), phone: str(b.phone, 20), email: str(b.email, 120), income: cents(b.income),
      job: str(b.job, 80), cep: str(b.cep, 9), address: str(b.address, 200), mother: str(b.mother, 120), consent: b.consent === true };
    if (!buyer.name || buyer.cpf.length !== 11) return res.status(400).json({ error: 'Informe nome e CPF (11 dígitos).' });
    if (!buyer.consent) return res.status(400).json({ error: 'Marque a autorização do cliente para a consulta de crédito (LGPD).' });
    const v = b.vehicleId ? vOf(req, b.vehicleId) : null;
    const rid = id();
    tx(db, () => {
      db.prepare('INSERT INTO credit_requests (id, tenant_id, vehicle_id, buyer, label, amount_cents, down_cents, months, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(rid, T(req), v?.id ?? null, encrypt(j(buyer)), `${buyer.name.split(' ')[0]} · ${mask(buyer.cpf)}`, cents(b.amount) ?? v?.price_cents ?? null, cents(b.down), intOf(b.months), req.me!.id, now());
      for (const bank of BANKS) db.prepare('INSERT INTO credit_quotes (id, tenant_id, request_id, bank, status, at) VALUES (?,?,?,?,?,?)').run(id(), T(req), rid, bank.key, 'aguardando', now());
    });
    audit(db, T(req), req.me!.id, 'credito.criar', { id: rid });
    res.json({ id: rid });
  });
  app.get('/api/auto/credit/:id', editor, (req, res) => {
    const r = db.prepare('SELECT * FROM credit_requests WHERE id = ? AND tenant_id = ?').get(String(req.params.id), T(req)) as any;
    if (!r) return res.status(404).json({ error: 'Ficha não encontrada.' });
    audit(db, T(req), req.me!.id, 'credito.ver', { id: r.id }); // LGPD: registro de quem viu os dados
    const v = r.vehicle_id ? db.prepare('SELECT * FROM vehicles WHERE id = ?').get(r.vehicle_id) : null;
    res.json({ id: r.id, buyer: pj(decrypt(r.buyer), {}), vehicle: v ? vehicleJson(v) : null, amount: r.amount_cents, down: r.down_cents, months: r.months, status: r.status, createdAt: r.created_at,
      quotes: (db.prepare('SELECT * FROM credit_quotes WHERE request_id = ?').all(r.id) as any[]).map((q) => ({ bank: q.bank, name: BANKS.find((b) => b.key === q.bank)?.name, status: q.status,
        released: q.released_cents, installment: q.installment_cents, months: q.months, rateMonth: q.rate_month, cetYear: q.cet_year, source: q.source, proof: q.proof_media_id ? `/api/media/${q.proof_media_id}/file` : null, note: q.note, at: q.at,
        portal: conn(db, T(req), 'banco', q.bank)?.config.portal ?? null })) });
  });
  /** Resultado de um banco: vem do portal do banco (digitado pelo operador, com comprovante opcional) ou de conector configurado. */
  app.post('/api/auto/credit/:id/quote/:bank', editor, (req, res) => {
    const r = db.prepare('SELECT id FROM credit_requests WHERE id = ? AND tenant_id = ?').get(String(req.params.id), T(req)) as any;
    const bank = String(req.params.bank), b = req.body ?? {};
    if (!r || !BANKS.some((x) => x.key === bank) || !QUOTE_STATUS.includes(b.status)) return res.status(400).json({ error: 'Dados inválidos.' });
    const proof = b.proofMediaId && db.prepare('SELECT 1 FROM media WHERE id = ? AND tenant_id = ?').get(String(b.proofMediaId), T(req)) ? String(b.proofMediaId) : null;
    const num = (v: unknown) => { const n = Number(String(v ?? '').replace(',', '.')); return Number.isFinite(n) && n > 0 ? n : null; };
    db.prepare('UPDATE credit_quotes SET status=?, released_cents=?, installment_cents=?, months=?, rate_month=?, cet_year=?, source=?, proof_media_id=COALESCE(?, proof_media_id), note=?, at=? WHERE request_id=? AND bank=?')
      .run(b.status, cents(b.released), cents(b.installment), intOf(b.months), num(b.rateMonth), num(b.cetYear), 'portal-digitado', proof, str(b.note, 300) || null, now(), r.id, bank);
    audit(db, T(req), req.me!.id, 'credito.resultado', { id: r.id, bank, status: b.status });
    res.json({ ok: true });
  });
  app.delete('/api/auto/credit/:id', owner, (req, res) => { // LGPD: exclusão a pedido do titular
    const r = db.prepare('SELECT id FROM credit_requests WHERE id = ? AND tenant_id = ?').get(String(req.params.id), T(req)) as any;
    if (!r) return res.status(404).json({ error: 'Ficha não encontrada.' });
    tx(db, () => { db.prepare('DELETE FROM credit_quotes WHERE request_id = ?').run(r.id); db.prepare('DELETE FROM credit_requests WHERE id = ?').run(r.id); });
    audit(db, T(req), req.me!.id, 'credito.excluir', { id: r.id });
    res.json({ ok: true });
  });

  // ───── logar uma vez, no PC da loja, nas contas que os robôs vão usar (Instagram, WhatsApp Web, portais) ─────
  app.post('/api/auto/logar-pc-loja', owner, (req, res) => {
    const jid = id();
    db.prepare('INSERT INTO jobs (id, tenant_id, version_id, op, payload, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)').run(jid, T(req), null, 'auto.portais', j({ login: true }), 'fila', now(), now());
    res.json({ jobId: jid });
  });
  // ───── portais dos bancos no PC da loja (motor + Playwright) ─────
  app.post('/api/auto/credit/:id/portais', editor, (req, res) => {
    const r = db.prepare('SELECT id FROM credit_requests WHERE id = ? AND tenant_id = ?').get(String(req.params.id), T(req)) as any;
    if (!r) return res.status(404).json({ error: 'Ficha não encontrada.' });
    const banks = BANKS.filter((b) => conn(db, T(req), 'banco', b.key)?.config.portal).map((b) => b.key);
    if (!banks.length) return res.status(400).json({ error: 'Nenhum banco com portal configurado. Configure em Configurações › Bancos.' });
    const jid = id();
    db.prepare('INSERT INTO jobs (id, tenant_id, version_id, op, payload, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)').run(jid, T(req), null, 'auto.portais', j({ requestId: r.id, banks }), 'fila', now(), now());
    audit(db, T(req), req.me!.id, 'credito.portais', { id: r.id, banks });
    res.json({ jobId: jid, banks: banks.length });
  });
  /** O motor busca os acessos na hora de abrir (nada de senha gravada na fila). Só o motor que pegou o trabalho, enquanto executa. */
  app.get('/api/engine/auto/portais/:id', g.engineAuth, (req, res) => {
    const e = (req as any).engine;
    const jb = db.prepare("SELECT * FROM jobs WHERE id = ? AND tenant_id = ? AND engine_id = ? AND op = 'auto.portais' AND status = 'executando'").get(String(req.params.id), e.tenant_id, e.id) as any;
    if (!jb) return res.status(404).json({ error: 'trabalho não encontrado' });
    const p = pj<any>(jb.payload, {});
    if (p.login) return res.json({ ficha: 'Entre uma vez em cada aba e marque "manter conectado". Os robôs usam estas sessões.', portals: [
      { bank: 'instagram', name: 'Instagram', portal: 'https://www.instagram.com/accounts/login/' }, { bank: 'whatsapp', name: 'WhatsApp Web', portal: 'https://web.whatsapp.com/' },
      ...PLATFORMS.filter((x) => x.url).map((x) => { const c = conn(db, e.tenant_id, 'anuncio', x.key); return { bank: x.key, name: x.name, portal: x.url!, user: c?.secret?.user || c?.config.user, password: c?.secret?.password }; })] });
    const r = db.prepare('SELECT * FROM credit_requests WHERE id = ? AND tenant_id = ?').get(p.requestId, e.tenant_id) as any;
    if (!r) return res.status(404).json({ error: 'ficha não encontrada' });
    const b = pj<any>(decrypt(r.buyer), {});
    const v = r.vehicle_id ? db.prepare('SELECT * FROM vehicles WHERE id = ?').get(r.vehicle_id) as any : null;
    const ficha = [`Nome: ${b.name}`, `CPF: ${b.cpf}`, b.birth && `Nascimento: ${b.birth}`, b.phone && `Celular: ${b.phone}`, b.email && `E-mail: ${b.email}`, b.income && `Renda: ${brl(b.income)}`,
      b.job && `Profissão: ${b.job}`, b.mother && `Mãe: ${b.mother}`, b.cep && `CEP: ${b.cep}`, b.address && `Endereço: ${b.address}`, v && `Veículo: ${title(v)}`, v?.plate && `Placa: ${v.plate}`,
      r.amount_cents && `Valor: ${brl(r.amount_cents)}`, r.down_cents && `Entrada: ${brl(r.down_cents)}`, r.months && `Prazo: ${r.months} meses`].filter(Boolean).join('\n');
    audit(db, e.tenant_id, null, 'credito.portais.motor', { id: r.id, engine: e.id });
    res.json({ ficha, portals: (p.banks as string[]).map((k) => { const c = conn(db, e.tenant_id, 'banco', k); return c?.config.portal ? { bank: k, name: BANKS.find((x) => x.key === k)?.name, portal: c.config.portal, user: c.secret?.user || c.config.user, password: c.secret?.password } : null; }).filter(Boolean) });
  });

  // ───── visão geral ─────
  app.get('/api/auto/overview', auth, (req, res) => {
    const t = T(req), c = (sql: string, ...a: any[]) => (db.prepare(sql).get(t, ...a) as any).n as number;
    res.json({
      estoque: { disponivel: c("SELECT COUNT(*) n FROM vehicles WHERE tenant_id = ? AND status = 'disponivel'"), reservado: c("SELECT COUNT(*) n FROM vehicles WHERE tenant_id = ? AND status = 'reservado'"),
        vendidoMes: c("SELECT COUNT(*) n FROM vehicles WHERE tenant_id = ? AND status = 'vendido' AND sold_at > ?", now() - 30 * 86_400_000),
        semFoto: c("SELECT COUNT(*) n FROM vehicles WHERE tenant_id = ? AND status != 'vendido' AND media = '[]'"),
        valor: (db.prepare("SELECT COALESCE(SUM(price_cents),0) n FROM vehicles WHERE tenant_id = ? AND status != 'vendido'").get(t) as any).n },
      anuncios: Object.fromEntries((db.prepare('SELECT status, COUNT(*) n FROM listings WHERE tenant_id = ? GROUP BY status').all(t) as any[]).map((r) => [r.status, r.n])),
      financiamentos: { abertas: c("SELECT COUNT(*) n FROM credit_requests WHERE tenant_id = ? AND status = 'aberta'"), aprovados: c("SELECT COUNT(*) n FROM credit_quotes WHERE tenant_id = ? AND status = 'aprovado'") },
      conexoes: { plataformas: c("SELECT COUNT(*) n FROM connectors WHERE tenant_id = ? AND kind = 'anuncio' AND secret IS NOT NULL"), bancos: c("SELECT COUNT(*) n FROM connectors WHERE tenant_id = ? AND kind = 'banco' AND (secret IS NOT NULL OR config LIKE '%portal%')") },
      recentes: (db.prepare('SELECT * FROM vehicles WHERE tenant_id = ? ORDER BY updated_at DESC LIMIT 6').all(t) as any[]).map((v) => vehicleJson(v)),
    });
  });

  // ───── site próprio (público) e feed para as plataformas ─────
  const store = (t: string) => db.prepare('SELECT name, city, state, phone FROM units WHERE tenant_id = ? ORDER BY name LIMIT 1').get(t) as any;
  const tenantSlug = process.env.STOCK_TENANT_SLUG ?? 'hiago'; // vitrine pública da loja desta instalação
  const tenantId = () => (db.prepare('SELECT id FROM tenants WHERE slug = ?').get(tenantSlug) as any)?.id as string | undefined;
  app.get('/loja', (_req, res) => { const t = tenantId(); if (!t) return res.status(404).end(); res.type('html').send(vitrine(db, t, store(t))); });
  app.get('/loja/carro/:id', (req, res) => {
    const t = tenantId(); const v = t && db.prepare("SELECT * FROM vehicles WHERE id = ? AND tenant_id = ? AND status != 'vendido'").get(String(req.params.id), t) as any;
    if (!v) return res.status(404).type('html').send('<p>Este carro já foi vendido. <a href="/loja">Ver estoque</a></p>');
    res.type('html').send(vitrine(db, t!, store(t!), v));
  });
  app.get('/loja/foto/:id/:n', (req, res) => {
    const t = tenantId(); const v = t && db.prepare("SELECT media FROM vehicles WHERE id = ? AND tenant_id = ? AND status != 'vendido'").get(String(req.params.id), t) as any;
    const mid = v ? pj<string[]>(v.media, [])[Number(req.params.n) || 0] : null;
    const m = mid && db.prepare("SELECT path, mime FROM media WHERE id = ? AND kind = 'image'").get(mid) as any;
    if (!m || !existsSync(m.path)) return res.status(404).end();
    res.set('Cache-Control', 'public, max-age=3600').type(m.mime).sendFile(m.path, { dotfiles: 'allow' });
  });
  app.get('/loja/feed/:token/estoque.:ext', (req, res) => {
    const t = tenantId();
    if (!t || String(req.params.token) !== feedToken(db, t)) return res.status(404).end();
    const base = `${req.protocol}://${req.get('host')}`;
    const items = (db.prepare("SELECT * FROM vehicles WHERE tenant_id = ? AND status = 'disponivel'").all(t) as any[]).map((v) => ({ id: v.id, placa_final: v.plate ? v.plate.slice(-1) : null,
      marca: v.brand, modelo: v.model, versao: v.version, carroceria: v.category, ano: v.year, preco: v.price_cents ? v.price_cents / 100 : null, km: v.km, cor: v.color, combustivel: v.fuel, cambio: v.transmission,
      opcionais: pj(v.features, []), descricao: v.description, fotos: pj<string[]>(v.media, []).map((_, i) => `${base}/loja/foto/${v.id}/${i}`), link: `${base}/loja/carro/${v.id}`, atualizado: new Date(v.updated_at).toISOString() }));
    res.set('Access-Control-Allow-Origin', '*'); // o site da loja (outro domínio) lê o estoque ao vivo
    if (req.params.ext === 'json') return res.json({ loja: store(t)?.name, gerado: new Date().toISOString(), veiculos: items });
    const x = (k: string, v: unknown) => `<${k}>${esc(v ?? '')}</${k}>`;
    res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><estoque>${items.map((i) => `<veiculo>${x('id', i.id)}${x('marca', i.marca)}${x('modelo', i.modelo)}${x('versao', i.versao)}${x('ano', i.ano)}${x('preco', i.preco)}${x('km', i.km)}${x('cor', i.cor)}${x('combustivel', i.combustivel)}${x('cambio', i.cambio)}${x('descricao', i.descricao)}<opcionais>${(i.opcionais as string[]).map((o) => x('opcional', o)).join('')}</opcionais><fotos>${i.fotos.map((f) => x('foto', f)).join('')}</fotos>${x('link', i.link)}${x('atualizado', i.atualizado)}</veiculo>`).join('')}</estoque>`);
  });
}
