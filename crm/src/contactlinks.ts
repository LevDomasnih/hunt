// Contact links ("Поделиться контактами"): a member shares chosen contacts of the home (directory entries, house contacts) and
// the price lists of the linked suppliers by an open link /c/<token>. Not src/shares.ts (that is "share a city").
//  - Live, not a snapshot: the page and its JSON are built at request time; a deleted entry drops out, a revoked link answers 410.
//  - Only the chosen entries leave: never the home, orders, money, chats, the sender's phone or the budget.
//  - Private persons: house contacts always, directory entries by `person` (NULL infers). A person's number goes out only
//    with consent 'yes' (asked by the agent: instruction kind 'clink_consent') or not at all (phone=0).
//  - Another Hunt server imports a link by reading /c/<token>.json through the SSRF guard (ssrf.ts safeJsonFetch).
import { Env, HttpError, json, body, now, rid, event, sensitive, dtf, sha256hex } from './util';
import { h } from './local';
import { rateLimit, bump, kvBudget } from './media';
import { member, type Role } from './roles';
import { animalInfo, countryOf } from './members';
import { normAddr } from './agent';
import { DIR_GROUPS, DIR_CHANNELS } from './life';
import { KINDS } from './orders';
import { parseImport, parseHours } from './order-text';
import { safeJsonFetch } from './ssrf';

type Row = Record<string, any>;
interface User { id: string; display_name: string; lang: string }

const VOTERS: Role[] = ['owner', 'member'];
const KEY_RE = /^ci_[a-z0-9]{4,40}$/;
const MAX_ITEMS = 30; // per link
const MAX_PAYLOAD_ITEMS = 50; // accepted from another server
const MAX_SUPPLIER_ITEMS = 500;
const HUNT_URL = 'https://github.com/LevDomasnih/hunt'; // "what is Hunt" (the same link as the site's "Поставить свой")
const SU_CHANNELS = ['whatsapp', 'telegram', 'phone'];
/** +62 811-0000-1234 / +7 701 000-00-00 / +66 8-0000-0000 for reading; anything else stays as written (copy keeps the raw value). */
export function prettyPhone(v: string): string {
  const d = v.replace(/\D/g, '');
  if (!/^\+?[\d\s()-]+$/.test(v.trim())) return v;
  if (d.startsWith('62') && d.length >= 11 && d.length <= 14) return `+62 ${d.slice(2, 5)}-${d.slice(5, 9)}-${d.slice(9)}`;
  if (d.startsWith('7') && d.length === 11) return `+7 ${d.slice(1, 4)} ${d.slice(4, 7)}-${d.slice(7, 9)}-${d.slice(9)}`;
  if (d.startsWith('66') && d.length === 11) return `+66 ${d.slice(2, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
  return v;
}
const BIG_UNITS = ['IDR', 'KZT', 'VND', 'UZS', 'KRW'];

const clean = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max).trim();
  return s || null;
};
const firstName = (n: unknown) => String(n ?? '').trim().split(/\s+/)[0] || null;
const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '');
const isNum = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

function newToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => (x % 36).toString(36)).join('');
}

/** A directory entry is a person when person=1, a business when 0; NULL: linked to a supplier or food / bikes → business. */
export function isPerson(d: { id?: string; person?: number | null; grp?: string | null }, supplierDirIds: Set<string>): boolean {
  if (d.person === 1) return true;
  if (d.person === 0) return false;
  return !(supplierDirIds.has(String(d.id)) || d.grp === 'food' || d.grp === 'bikes');
}

// ---------------------------------------------------------------- reading a link (live)

interface Resolved { it: Row; row: Row | null; person: boolean; visible: boolean; supplier_id: string | null }

/** The items of some links with the rows they point to (one batch whatever the number of links). */
async function resolveItems(env: Env, sid: string, linkIds: string[]): Promise<Map<string, Resolved[]>> {
  const ids = JSON.stringify(linkIds);
  const DB = env.DB;
  const [itR, dirR, hcR, suR] = await DB.batch<Row>([
    DB.prepare('SELECT * FROM contact_link_items WHERE link_id IN (SELECT value FROM json_each(?1)) ORDER BY link_id, sort').bind(ids),
    DB.prepare(`SELECT * FROM directory WHERE search_id=?1 AND id IN (SELECT ref_id FROM contact_link_items WHERE kind='dir' AND link_id IN (SELECT value FROM json_each(?2)))`).bind(sid, ids),
    DB.prepare(`SELECT * FROM house_contacts WHERE search_id=?1 AND id IN (SELECT ref_id FROM contact_link_items WHERE kind='house' AND link_id IN (SELECT value FROM json_each(?2)))`).bind(sid, ids),
    DB.prepare('SELECT id, dir_entry_id, hidden FROM suppliers WHERE search_id=?1 AND dir_entry_id IS NOT NULL ORDER BY hidden, sort, created_at').bind(sid),
  ]);
  const dirs = new Map((dirR.results ?? []).map((d) => [d.id as string, d]));
  const house = new Map((hcR.results ?? []).map((d) => [d.id as string, d]));
  const suDirs = new Set((suR.results ?? []).map((x) => x.dir_entry_id as string));
  const suOf = new Map<string, string>();
  for (const x of suR.results ?? []) if (!x.hidden && !suOf.has(x.dir_entry_id)) suOf.set(x.dir_entry_id, x.id);
  const out = new Map<string, Resolved[]>();
  for (const it of itR.results ?? []) {
    const row = it.kind === 'house' ? house.get(it.ref_id) ?? null : dirs.get(it.ref_id) ?? null;
    const person = it.kind === 'house' ? true : row ? isPerson(row, suDirs) : false;
    // A person's number goes out only with their consent; without the number (phone=0) the entry may go as is.
    const visible = !!row && it.consent !== 'no' && (!(person && it.phone) || it.consent === 'yes');
    const supplier_id = it.kind === 'dir' && row && it.prices ? suOf.get(row.id) ?? null : null;
    let list = out.get(it.link_id);
    if (!list) { list = []; out.set(it.link_id, list); }
    list.push({ it, row, person, visible, supplier_id });
  }
  return out;
}

/** The link as the Mini App and the agent see it (counters, every item with its live name and consent). */
function linkView(env: Env, l: Row, items: Resolved[]) {
  return {
    id: l.id, token: l.token, url: `${env.PUBLIC_URL}/c/${l.token}`, title: l.title ?? null, note: l.note ?? null, sign: !!l.sign, status: l.status,
    opens: Number(l.opens ?? 0), adds: Number(l.adds ?? 0), created_at: l.created_at, revoked_at: l.revoked_at ?? null, created_by: l.created_by,
    items: items.map((r) => ({ id: r.it.id, kind: r.it.kind, ref_id: r.it.ref_id, name: r.row?.name ?? null, person: r.person, prices: !!r.it.prices, phone: !!r.it.phone, consent: r.it.consent ?? null, visible: r.visible })),
  };
}

export async function linksOf(env: Env, sid: string) {
  const rows = (await env.DB.prepare('SELECT * FROM contact_links WHERE search_id=? ORDER BY created_at DESC LIMIT 100').bind(sid).all<Row>()).results ?? [];
  const items = rows.length ? await resolveItems(env, sid, rows.map((l) => l.id as string)) : new Map<string, Resolved[]>();
  return rows.map((l) => linkView(env, l, items.get(l.id) ?? []));
}
async function oneLink(env: Env, sid: string, id: string) {
  const l = await env.DB.prepare('SELECT * FROM contact_links WHERE id=? AND search_id=?').bind(id, sid).first<Row>();
  if (!l) throw new HttpError(404, 'no_link', `Contact link ${id} is not in this search`);
  return l;
}

const LINK_SQL = `SELECT l.*, s.region, u.display_name, u.lang ulang, m.animal FROM contact_links l JOIN searches s ON s.id=l.search_id
  LEFT JOIN users u ON u.id=l.created_by LEFT JOIN members m ON m.search_id=l.search_id AND m.user_id=l.created_by WHERE l.token=?`;
const linkByToken = (env: Env, token: string) => env.DB.prepare(LINK_SQL).bind(token).first<Row>();

const HC_ROLE: Record<string, [string, string]> = {
  owner: ['Хозяин', 'Owner'], manager: ['Управляющий', 'Manager'], cleaning: ['Уборка', 'Cleaning'], pool: ['Бассейн', 'Pool'], garden: ['Сад', 'Garden'],
  repair: ['Ремонт', 'Repairs'], security: ['Охрана', 'Security'], internet: ['Интернет', 'Internet'], other: ['Дом', 'Home'],
};
const PERIOD: Record<string, [string, string]> = { month: ['мес', 'month'], week: ['нед', 'week'], visit: ['визит', 'visit'], once: ['раз', 'once'] };

/** The public payload v1 (core/API.md "Contact links"), built from the current rows. */
async function payload(env: Env, l: Row, lang?: 'ru' | 'en') {
  const en = (lang ?? (l.ulang === 'ru' ? 'ru' : 'en')) === 'en';
  const items = (await resolveItems(env, l.search_id, [l.id])).get(l.id) ?? [];
  const vis = items.filter((r) => r.visible);
  const suIds = vis.map((r) => r.supplier_id).filter(Boolean) as string[];
  const DB = env.DB;
  const [suR, siR] = suIds.length ? await DB.batch<Row>([
    DB.prepare('SELECT * FROM suppliers WHERE id IN (SELECT value FROM json_each(?1))').bind(JSON.stringify(suIds)),
    DB.prepare(`SELECT supplier_id, name_id, name_ru, name_en, grp, unit, step, price, price_unsure, by_request, price_at, toy, top FROM supplier_items
      WHERE hidden=0 AND supplier_id IN (SELECT value FROM json_each(?1)) ORDER BY supplier_id, sort, name_id`).bind(JSON.stringify(suIds)),
  ]) : [{ results: [] }, { results: [] }];
  const sus = new Map((suR.results ?? []).map((s) => [s.id as string, s]));
  const siBy = new Map<string, Row[]>();
  for (const i of siR.results ?? []) { const a = siBy.get(i.supplier_id) ?? []; if (a.length < MAX_SUPPLIER_ITEMS) a.push(i); siBy.set(i.supplier_id, a); }
  const a = l.sign ? animalInfo(l.region, l.animal) : null;
  return {
    v: 1, token: l.token, url: `${env.PUBLIC_URL}/c/${l.token}`, title: l.title ?? null, note: l.note ?? null, created_at: l.created_at,
    from: { name: l.sign ? firstName(l.display_name) : null, animal: a ? `${env.PUBLIC_URL}/toys/${a.pack}/${a.slug}-192.webp` : null },
    items: vis.map((r) => {
      const d = r.row!, ph = !!r.it.phone;
      const su = r.supplier_id ? sus.get(r.supplier_id) : null;
      const its = su ? siBy.get(su.id) ?? [] : [];
      if (r.it.kind === 'house') {
        const role = HC_ROLE[d.role] ? d.role : 'other';
        const cost = d.cost ? `${money(Number(d.cost), String(d.currency ?? ''), !en).trim()}${PERIOD[d.period] ? `/${PERIOD[d.period][en ? 1 : 0]}` : ''}` : null;
        const tel = d.channel === 'whatsapp' || d.channel === 'phone' ? d.address ?? null : null;
        return { key: r.it.id, name: d.name, subtitle: [HC_ROLE[role][en ? 1 : 0], cost, d.schedule].filter(Boolean).join(' · ') || null, grp: 'home', icon: role, person: true,
          channel: ph ? d.channel ?? null : null, address: ph ? d.address ?? null : null, phone: ph ? tel : null, map_url: null, lat: null, lng: null, supplier: null };
      }
      return {
        key: r.it.id, name: d.name, subtitle: d.subtitle ?? null, grp: d.grp, icon: d.icon ?? null, person: r.person,
        channel: ph ? d.channel ?? null : null, address: ph ? d.address ?? null : null, phone: ph ? d.phone ?? null : null,
        map_url: ph ? d.map_url ?? null : null, lat: ph ? d.lat ?? null : null, lng: ph ? d.lng ?? null : null,
        supplier: su ? {
          name: su.name, kind: su.kind, hours: su.hours ?? null, min_free_delivery: su.min_free_delivery ?? null, delivery_fee: su.delivery_fee ?? null,
          delivery_note_ru: su.delivery_note_ru ?? null, delivery_note_en: su.delivery_note_en ?? null, note_ru: su.note_ru ?? null, note_en: su.note_en ?? null,
          lang: su.lang, currency: su.currency, price_at: its.reduce<string | null>((m, i) => (i.price_at && (!m || i.price_at > m) ? i.price_at : m), null),
          items: its.map((i) => ({ name_id: i.name_id, name_ru: i.name_ru, name_en: i.name_en, grp: i.grp, unit: i.unit, step: i.step, price: i.price ?? null,
            price_unsure: !!i.price_unsure, by_request: !!i.by_request, price_at: i.price_at ?? null, toy: i.toy ?? null, top: i.top ?? null })),
        } : null,
      };
    }),
  };
}
export type Payload = Awaited<ReturnType<typeof payload>>;
type PItem = Payload['items'][number];

// ---------------------------------------------------------------- the public page and JSON: /c/<token>[.json | /<item> | /added]

const noStore = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
const pjson = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { ...noStore, 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' } });

export async function handleContactPage(req: Request, env: Env, path: string): Promise<Response> {
  const m = path.match(/^\/c\/([a-z0-9]{10,40})(?:(\.json)|\/(added)|\/(ci_[a-z0-9]{4,40}))?\/?$/);
  const isJson = !!m?.[2] || !!m?.[3];
  const notFound = () => (isJson ? pjson({ error: 'not_found' }, 404) : new Response('Not found', { status: 404, headers: { ...noStore, 'content-type': 'text/plain; charset=utf-8' } }));
  if (!m) return notFound();
  if (req.method === 'OPTIONS' && m[2]) return new Response(null, { status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400' } });
  if (m[3] ? req.method !== 'POST' : req.method !== 'GET' && req.method !== 'HEAD') return isJson ? pjson({ error: 'method' }, 405) : notFound();
  const l = await linkByToken(env, m[1]);
  if (!l) return notFound();
  const ip = req.headers.get('cf-connecting-ip') ?? 'local';
  const fromName = l.sign ? firstName(l.display_name) : null;
  const lang = pageLang(req);
  if (l.status !== 'active') return m[2] || m[3] ? pjson({ error: 'revoked', from: { name: fromName } }, 410) : revokedPage(l, lang);
  if (m[3]) {
    // Another server reports how many contacts it added from this link (best effort, no auth: only a counter).
    await rateLimit(env, 'clink-added', ip, 30);
    await rateLimit(env, 'clink-added-link', l.id, 300);
    const b = await req.json().catch(() => null) as Row | null;
    const n = Math.trunc(Number(b?.n));
    if (!(n >= 1 && n <= MAX_PAYLOAD_ITEMS)) return pjson({ error: 'bad_n', message: 'n must be 1..50' }, 400);
    await env.DB.prepare("UPDATE contact_links SET adds=adds+? WHERE id=? AND status='active'").bind(n, l.id).run();
    return pjson({ ok: true });
  }
  if (m[2]) return pjson(await payload(env, l));
  // Opens: once per IP, link and UTC day (D1 counters, pruned after two days; KV writes are kept for media).
  const seen = await bump(env, `clo:${l.id}:${(await sha256hex(ip)).slice(0, 16)}:${new Date().toISOString().slice(0, 10)}`);
  if (seen === 1) await env.DB.prepare('UPDATE contact_links SET opens=opens+1 WHERE id=?').bind(l.id).run();
  const p = await payload(env, l, lang);
  if (m[4]) {
    const it = p.items.find((x) => x.key === m[4]);
    return it ? itemPage(env, l, p, it, lang) : notFound();
  }
  return p.items.length === 1 ? itemPage(env, l, p, p.items[0], lang, true) : listPage(env, l, p, lang);
}

/** Russian unless ?lang=en or the browser puts English before Russian. */
function pageLang(req: Request): 'ru' | 'en' {
  const q = new URL(req.url).searchParams.get('lang');
  if (q === 'en' || q === 'ru') return q;
  const al = (req.headers.get('accept-language') ?? '').toLowerCase().split(',').map((x) => x.trim().slice(0, 2));
  const en = al.indexOf('en'), ru = al.indexOf('ru');
  return en >= 0 && (ru < 0 || en < ru) ? 'en' : 'ru';
}

// --- Russian names: the genitive ("от Льва"); anything unusual stays as written. Verbs never take a gender guessed from a name.
function genRu(n: string): string {
  if (/^лев$/i.test(n)) return n[0] === 'Л' ? 'Льва' : 'льва';
  if (/^павел$/i.test(n)) return 'Павла';
  if (!/^[а-яё-]+$/i.test(n)) return n;
  if (/ья$/i.test(n)) return n.slice(0, -1) + 'и';
  if (/я$/i.test(n)) return n.slice(0, -1) + 'и';
  if (/[гкхжшщч]а$/i.test(n)) return n.slice(0, -1) + 'и';
  if (/а$/i.test(n)) return n.slice(0, -1) + 'ы';
  if (/[йь]$/i.test(n)) return n.slice(0, -1) + 'я';
  if (/[бвгджзклмнпрстфхцчшщ]$/i.test(n)) return n + 'а';
  return n;
}
function plRu(n: number, one: string, few: string, many: string) {
  const a = Math.abs(n) % 100, b = a % 10;
  return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many;
}

function money(n: number, cur: string, ru: boolean): string {
  const t = (x: number) => (Math.round(x * 10) / 10).toString().replace('.', ru ? ',' : '.');
  if (BIG_UNITS.includes(cur)) {
    if (n >= 1e6) return `${t(n / 1e6)} ${ru ? 'млн' : 'M'}`;
    if (n >= 1e3) return `${t(n / 1e3)}${ru ? ' тыс' : 'k'}`;
  }
  return `${n.toLocaleString(ru ? 'ru-RU' : 'en-US')} ${cur}`;
}
const UNIT: Record<string, [string, string]> = { kg: ['кг', 'kg'], pcs: ['шт', 'pc'], pack: ['уп', 'pack'], bunch: ['пучок', 'bunch'], '30pcs': ['30 шт', '30 pcs'] };
const ddmm = (d: string | null) => (d && /^\d{4}-\d{2}-\d{2}/.test(d) ? `${d.slice(8, 10)}.${d.slice(5, 7)}` : '');
const TOY_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const GRP_TOY: Record<string, string> = { bikes: 'scooter', food: 'bag', home: 'key' };
const ROLE_TOY: Record<string, string> = { cleaning: 'broom', owner: 'key', manager: 'key' };

/** Goods toys of an entry: its supplier's items with toys (the top ones first), else one toy by group or role. */
function toysOf(it: PItem, n: number): string[] {
  const su = it.supplier?.items ?? [];
  const withToy = su.filter((i) => i.toy && TOY_RE.test(i.toy)).sort((a, b) => (a.top ?? 99) - (b.top ?? 99));
  const out: string[] = [];
  for (const i of withToy) { if (!out.includes(i.toy!)) out.push(i.toy!); if (out.length >= n) break; }
  if (!out.length) out.push(it.grp === 'home' ? ROLE_TOY[String(it.icon)] ?? 'phone' : GRP_TOY[it.grp] ?? 'phone');
  return out;
}
const toyImg = (t: string, size: 192 | 384, cls = '') => `<img class="${cls}" src="/goods/${h(t)}-${size}.webp" srcset="/goods/${h(t)}-192.webp 192w, /goods/${h(t)}-384.webp 384w" sizes="${size === 384 ? '200px' : '72px'}" alt="" loading="lazy" decoding="async">`;

const IC: Record<string, string> = {
  chev: '<path d="m9 18 6-6-6-6"/>', back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>', arrow: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  out: '<path d="M7 7h10v10"/><path d="M7 17 17 7"/>', plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>', help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  chat: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>', pin: '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
  phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>',
  truck: '<path d="M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2"/><path d="M15 18H9"/><path d="M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14"/><circle cx="17" cy="18" r="2"/><circle cx="7" cy="18" r="2"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
};
const ic = (n: string, cls = 'ic') => `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${IC[n]}</svg>`;

/** Where to write: WhatsApp / Telegram / a call. */
function writeUrl(it: PItem): string | null {
  const a = it.address ?? it.phone;
  if (!a) return null;
  if (it.channel === 'whatsapp' && digits(a).length >= 6) return `https://wa.me/${digits(a)}`;
  if (it.channel === 'telegram' && /^@?[a-z0-9_]{4,32}$/i.test(a)) return `https://t.me/${a.replace(/^@/, '')}`;
  return it.phone && digits(it.phone).length >= 6 ? `tel:+${digits(it.phone)}` : null;
}

const SCREEN: Record<string, string> = { bali: '#E8E35C', kz: '#9ED0F2', th: '#FFB65C' }; // the packs' theme.yaml `screen:` (as the other public pages)

// Wide screens (≥ 1024 px, approved design/desktop D5): a two-column web page, no app chrome. Below the breakpoint the phone
// page stays as it is; the pieces only the wide page uses (.det, .addw, .wr) are hidden there.
const WIDE_CSS = `.top{max-width:1440px;padding:28px 40px 0;min-height:68px}.logo{font-size:30px}.top>.pill{min-height:40px;padding:0 16px;font-size:15px}
main{max-width:1440px;padding:24px 40px 72px;isolation:isolate}.sheet-wrap,.sheet-wrap:target{display:none}
main.two{display:grid;grid-template-columns:minmax(0,560fr) minmax(0,680fr);column-gap:40px;align-items:start}.two .rc{grid-column:2;margin-top:8px}
.two h1{font-size:clamp(64px,6.7vw,96px);line-height:.96;text-wrap:balance}.two .word{top:400px;left:-24px;font-size:320px}
.wr{display:inline-flex;min-height:44px;padding:0 16px;font-size:15px}
:is(.det,.pan) .rows{margin:0;border-top:1px solid var(--line)}:is(.det,.pan) .row{padding:10px 0;gap:14px;min-height:0}
:is(.det,.pan) .disc{width:44px;height:44px}:is(.det,.pan) .disc .ic,:is(.det,.pan) .round .ic{width:18px;height:18px}:is(.det,.pan) .round{width:44px;height:44px}
:is(.det,.pan) .grow b{font-size:18px;font-weight:600;letter-spacing:-.022em}:is(.det,.pan) .grow span{font-size:14px}
:is(.det,.pan) .ph{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;margin:0;padding:12px 0 4px;border-top:1px solid var(--line);color:var(--muted);font-size:15px}
:is(.det,.pan) .ph b{color:var(--ink);font-weight:700}.ph .all{margin-left:auto;display:inline-flex;align-items:center;gap:2px;color:var(--ink);font-weight:600;text-decoration:none;min-height:32px}.ph .all .ic{width:18px;height:18px}
:is(.det,.pan) .items{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);column-gap:28px;border-top:0}:is(.det,.pan) .items li+li{border-top:0}
:is(.det,.pan) .items .row{padding:5px 0;min-height:0;gap:10px}:is(.det,.pan) .thumb.s,:is(.det,.pan) .thumb.s img{width:36px;height:36px}
:is(.det,.pan) .items .grow b{font-size:16px;font-weight:500;letter-spacing:-.019em}:is(.det,.pan) .pr{font-size:16px;font-weight:700}
:is(.det,.pan) .ask{display:inline-block;padding:2px 9px;font-size:14px;font-weight:500;box-shadow:inset 0 0 0 1px var(--ink);border-radius:999px;white-space:nowrap}
.addw{display:block;margin-top:14px;padding:22px 24px 24px;border-radius:30px;background:var(--fill);color:var(--on)}
.addw h2{margin:0;font-size:28px;line-height:1.15;letter-spacing:-.036em;font-weight:700}.addw .asub{margin:2px 0 16px;color:var(--wsec);font-size:15px}
.ways{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:20px}.way{display:flex;flex-direction:column;gap:6px;min-width:0;color:inherit;text-decoration:none}
.wtop{display:flex;align-items:center;justify-content:space-between;padding-bottom:4px}.wic{display:grid;place-items:center;width:40px;height:40px;border-radius:50%;background:var(--well);color:var(--on)}.wic.main{background:var(--stk);color:#151413}.wic .ic{width:18px;height:18px}
.way b{font-size:17px;font-weight:600;letter-spacing:-.024em;line-height:1.25}.way .wd{color:var(--wsec);font-size:14px;line-height:1.35}
.addw .round{width:44px;height:44px;box-shadow:inset 0 0 0 1.5px var(--on);color:var(--on)}.addw .round.fill{background:var(--on);color:var(--fill);box-shadow:none}.addw .round.ok{background:#1B5230;color:#fff;box-shadow:none}.addw .round .ic{width:18px;height:18px}
a.way:hover b{text-decoration:underline}`;

function shell(lang: 'ru' | 'en', title: string, ground: string | null, extraCss: string, body: string, status = 200): Response {
  const nonce = crypto.getRandomValues(new Uint8Array(16)).reduce((s, x) => s + x.toString(16).padStart(2, '0'), '');
  const ru = lang === 'ru';
  const css = `:root{--ground:${ground ?? '#E6E4DF'};--ink:#151413;--muted:${ground ? '#46433D' : '#5F5C56'};--line:#1514131F;--dots:#1514131C;--fill:#151413;--on:#F2F0EA;--paper:#FFFFFF;--sheet:#F2F0EA;--disc:#FFFFFF99;--opt:#FFFFFF;--grab:#15141333;--word:rgba(21,20,19,.11);--stk:#F2E33A;--panel:#FFFFFF8F;--wsec:#B5B0A6;--well:#2A2825}
@media (prefers-color-scheme:dark){:root{--ground:#151413;--ink:#F2F0EA;--muted:#A9A59C;--line:#F2F0EA26;--dots:#F2F0EA1F;--fill:#F2F0EA;--on:#151413;--paper:#22201E;--sheet:#22201E;--disc:#F2F0EA14;--opt:#F2F0EA1A;--grab:#F2F0EA40;--word:rgba(242,240,234,.07);--panel:#F2F0EA14;--wsec:#5F5C56;--well:#E2DED5}}
*{box-sizing:border-box}html{background:var(--ground);overflow-x:clip}body{margin:0;min-height:100vh;background-color:var(--ground);background-image:radial-gradient(var(--dots) 1px,transparent 1.3px);background-size:18px 18px;color:var(--ink);font:16px/1.4 "Inter Tight","Inter",-apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;letter-spacing:-.012em;overflow-x:hidden}
:focus-visible{outline:3px solid #1F6BFF;outline-offset:2px}a{color:inherit}
.top{max-width:560px;margin:0 auto;padding:16px 20px 0;display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:62px}.logo{font-weight:800;font-size:28px;letter-spacing:-.06em}
main{position:relative;max-width:560px;margin:0 auto;padding:8px 20px 120px;overflow-x:clip;isolation:isolate}
.pill{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:46px;padding:0 20px;border-radius:999px;box-shadow:inset 0 0 0 1.5px var(--ink);text-decoration:none;font-weight:500;font-size:16px;background:transparent;color:var(--ink);border:0;font-family:inherit;cursor:pointer}
.pill.fill{background:var(--fill);color:var(--on);box-shadow:none;font-weight:600}.pill .ic{width:22px;height:22px}
.round{display:inline-grid;place-items:center;width:46px;height:46px;flex:none;border-radius:50%;box-shadow:inset 0 0 0 1.5px var(--ink);background:transparent;color:var(--ink);border:0;cursor:pointer;text-decoration:none}.round.fill{background:var(--fill);color:var(--on);box-shadow:none}
.round.ok{background:#1B5230;color:#fff;box-shadow:none}.ic{width:24px;height:24px;flex:none}
.word{position:absolute;left:-10px;top:40px;z-index:-1;font-size:200px;line-height:.9;font-weight:800;letter-spacing:-.06em;color:var(--word);filter:blur(.09em);white-space:nowrap;pointer-events:none;user-select:none}
h1{margin:0;font-size:58px;line-height:.94;letter-spacing:-.055em;font-weight:800;overflow-wrap:anywhere}
.disc{display:grid;place-items:center;width:52px;height:52px;flex:none;border-radius:50%;background:var(--disc)}.disc.ink{background:var(--fill);color:var(--on)}
.av{position:relative;display:inline-block;flex:none;width:52px;height:52px;border-radius:50%;box-shadow:0 0 0 3.5px #fff;overflow:visible}.av img{position:absolute;left:-8%;bottom:6%;width:116%;height:auto}
.rows{list-style:none;margin:0;padding:0}.rows li+li{border-top:1px solid var(--line)}
.row{display:flex;align-items:center;gap:16px;padding:16px 0;text-decoration:none;color:inherit;min-height:60px}
.grow{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}.grow b{font-size:20px;font-weight:600;letter-spacing:-.03em;overflow-wrap:anywhere}.grow span{color:var(--muted);font-size:15px}
.thumb{width:64px;height:64px;flex:none;display:grid;place-items:center}.thumb img{width:64px;height:64px;object-fit:contain}
.sticker{position:absolute;display:grid;place-items:center;width:108px;height:108px;border-radius:50%;background:var(--stk);color:#151413;font-weight:700;font-size:15px;line-height:1.08;text-align:center;padding:12px;box-shadow:0 8px 18px rgba(0,0,0,.18);transform:rotate(-12deg)}
.dock{position:fixed;left:0;right:0;bottom:0;z-index:5;padding:12px 20px calc(16px + env(safe-area-inset-bottom));pointer-events:none}.dock>div{max-width:520px;margin:0 auto;display:flex;gap:12px;pointer-events:auto}
.dock .pill{min-height:56px;font-size:18px;flex:1}.dock .pill.out{flex:0 0 auto;background:var(--ground)}
.sheet-wrap{display:none;position:fixed;inset:0;z-index:20}.sheet-wrap:target{display:block}.scrim{position:absolute;inset:0;background:rgba(21,20,19,.5)}
.sheet{position:absolute;left:0;right:0;bottom:0;max-width:560px;margin:0 auto;background:var(--sheet);border-radius:30px 30px 0 0;padding:12px 20px calc(28px + env(safe-area-inset-bottom));animation:up .28s cubic-bezier(.2,.9,.3,1.1)}
.grab{display:block;width:40px;height:5px;border-radius:9px;background:var(--grab);margin:0 auto 18px}.sheet h2{margin:0;font-size:34px;line-height:1;letter-spacing:-.05em;font-weight:800}.sheet .sub{margin:6px 0 10px;color:var(--muted)}
.sheet .row .disc{background:var(--opt);color:var(--ink)}.sheet .row .disc.ink{background:var(--fill);color:var(--on)}.sheet .grow b{font-size:19px}
.toast{position:fixed;left:50%;bottom:96px;transform:translateX(-50%);background:var(--fill);color:var(--on);padding:10px 16px;border-radius:999px;font-weight:600;opacity:0;transition:opacity .2s;pointer-events:none;z-index:30}.toast.on{opacity:1}
@keyframes up{from{transform:translateY(40px);opacity:.4}}
@media (prefers-reduced-motion:reduce){.sheet{animation:none}.caret{animation:none!important}}
@media (max-width:380px){h1{font-size:46px}.word{font-size:160px}.sticker{width:92px;height:92px;font-size:13px}}
.wr,.det,.addw{display:none}
@media (min-width:1024px){${WIDE_CSS}}
@media (min-width:1024px) and (max-width:1279px){:is(.det,.pan) .items{grid-template-columns:minmax(0,1fr)}}
@media (min-width:1280px){.top,main{padding-left:80px;padding-right:80px}}
${extraCss}`;
  const js = `(function(){var t=document.getElementById('toast');document.querySelectorAll('[data-copy]').forEach(function(b){b.addEventListener('click',function(){var v=b.getAttribute('data-copy');var done=function(){b.classList.add('ok');if(t){t.classList.add('on');setTimeout(function(){t.classList.remove('on');b.classList.remove('ok')},1600)}};if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(v).then(done,function(){window.prompt('',v)});else window.prompt('',v);});});document.addEventListener('keydown',function(e){if(e.key==='Escape'&&location.hash==='#add')location.hash='';});var mq=window.matchMedia&&window.matchMedia('(min-width:1024px)');var heads=document.querySelectorAll('a[data-open]');var sync=function(){heads.forEach(function(a){if(mq&&mq.matches)a.setAttribute('aria-expanded',a.parentNode.classList.contains('open')?'true':'false');else a.removeAttribute('aria-expanded');});};heads.forEach(function(a){a.addEventListener('click',function(e){if(!mq||!mq.matches)return;e.preventDefault();var li=a.parentNode,was=li.classList.contains('open');heads.forEach(function(x){x.parentNode.classList.remove('open');});if(!was)li.classList.add('open');sync();});});sync();if(mq&&mq.addEventListener)mq.addEventListener('change',sync);})();`;
  const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark"><title>${h(title)}</title><style nonce="${nonce}">${css}</style></head><body>${body}<p class="toast" id="toast" role="status" aria-live="polite">${ru ? 'Скопировано' : 'Copied'}</p><script nonce="${nonce}">${js}</script></body></html>`;
  return new Response(html, { status, headers: { ...noStore, 'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; img-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` } });
}

const HEX = /^#[0-9a-f]{3,8}$/i;
/** The sender: their animal toy in its disc (CSS in the <style>: the CSP has no inline styles) and the name lines. */
function sender(l: Row, ru: boolean) {
  const a = l.sign ? animalInfo(l.region, l.animal) : null;
  const css = a && HEX.test(a.bg_light) && HEX.test(a.bg_dark) ? `.av{background:${a.bg_light}}@media (prefers-color-scheme:dark){.av{background:${a.bg_dark}}}` : '';
  const av = a ? `<span class="av" aria-hidden="true"><img src="/toys/${h(a.pack)}/${h(a.slug)}-192.webp" alt="" decoding="async"></span>` : '';
  return { a, css, av, name: l.sign ? firstName(l.display_name) : null, ru };
}

interface Way { icon: string; main?: boolean; title: string; desc: string; href?: string; copy?: string; act: string }
/** The ways to add the contacts: the phone sheet and the wide block show the same three. */
function ways(env: Env, l: Row, ru: boolean, name: string | null): Way[] {
  const me = name ? (ru ? `Я в Hunt у ${genRu(name)}` : `I'm in ${name}'s Hunt`) : ru ? 'Я в этом Hunt' : "I'm in this Hunt";
  const out: Way[] = [];
  if (env.BOT_USERNAME) out.push({ icon: 'users', main: true, title: me, desc: ru ? 'Откроется приложение, контакты лягут в вашу компанию' : 'The app opens and the contacts go to your group', href: `https://t.me/${env.BOT_USERNAME}?startapp=c_${l.token}`, act: 'arrow' });
  out.push({ icon: 'send', title: ru ? 'У меня свой Hunt' : 'I run my own Hunt', desc: ru ? 'Перешлите ссылку своему боту Hunt или вставьте в «Контакты → +»' : 'Forward the link to your Hunt bot or paste it in Contacts → +', copy: `${env.PUBLIC_URL}/c/${l.token}`, act: 'copy' });
  out.push({ icon: 'help', title: ru ? 'Пока нет Hunt' : 'No Hunt yet', desc: ru ? 'Номера можно скопировать в карточке. Или поставить Hunt себе' : 'Copy the numbers from the cards. Or set up Hunt for yourself', href: HUNT_URL, act: 'out' });
  return out;
}
function addSub(p: Payload, ru: boolean): string {
  const n = p.items.length, prices = p.items.some((i) => i.supplier);
  return ru ? `${n} ${plRu(n, 'контакт', 'контакта', 'контактов')}${prices ? ' и прайсы' : ''}. Как у вас?` : `${n} contact${n === 1 ? '' : 's'}${prices ? ' and price lists' : ''}. Which is you?`;
}
const NEWTAB = ' target="_blank" rel="noopener noreferrer"';

function sheet(env: Env, l: Row, p: Payload, ru: boolean, name: string | null): string {
  const row = (x: Way) => x.copy
    ? `<li><div class="row"><span class="disc">${ic(x.icon)}</span><span class="grow"><b>${h(x.title)}</b><span>${h(x.desc)}</span></span><button class="round fill" type="button" data-copy="${h(x.copy)}" aria-label="${ru ? 'Скопировать ссылку' : 'Copy the link'}">${ic('copy')}</button></div></li>`
    : `<li><a class="row" href="${h(x.href ?? '')}"${x.main ? '' : NEWTAB}><span class="disc${x.main ? ' ink' : ''}">${ic(x.icon)}</span><span class="grow"><b>${h(x.title)}</b><span>${h(x.desc)}</span></span>${ic(x.act)}</a></li>`;
  return `<div class="sheet-wrap" id="add" role="dialog" aria-modal="true" aria-labelledby="add-h"><a class="scrim" href="#" aria-label="${ru ? 'Закрыть' : 'Close'}"></a><div class="sheet"><span class="grab" aria-hidden="true"></span>
<h2 id="add-h">${ru ? 'Добавить в Hunt' : 'Add to Hunt'}</h2><p class="sub">${h(addSub(p, ru))}</p><ul class="rows">
${ways(env, l, ru, name).map(row).join('\n')}
</ul></div></div>`;
}

/** Wide screens: the sheet becomes a block under the contacts with the ways side by side (black = the decision; paper at night). */
function addBlock(env: Env, l: Row, p: Payload, ru: boolean, name: string | null): string {
  const way = (x: Way) => {
    const disc = `<span class="wic${x.main ? ' main' : ''}">${ic(x.icon)}</span>`;
    const text = `<b>${h(x.title)}</b><span class="wd">${h(x.desc)}</span>`;
    return x.copy
      ? `<div class="way"><span class="wtop">${disc}<button class="round" type="button" data-copy="${h(x.copy)}" aria-label="${ru ? 'Скопировать ссылку' : 'Copy the link'}">${ic('copy')}</button></span>${text}</div>`
      : `<a class="way" href="${h(x.href ?? '')}"${x.main ? '' : NEWTAB}><span class="wtop">${disc}<span class="round${x.main ? ' fill' : ''}">${ic(x.act)}</span></span>${text}</a>`;
  };
  return `<section class="addw" aria-labelledby="addw-h"><h2 id="addw-h">${ru ? 'Добавить в Hunt' : 'Add to Hunt'}</h2><p class="asub">${h(addSub(p, ru))}</p><div class="ways">${ways(env, l, ru, name).map(way).join('')}</div></section>`;
}

const fmtDay = (iso: string, ru: boolean) => dtf(ru ? 'ru-RU' : 'en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(iso));
const pick = (ru: boolean, r: string | null | undefined, e: string | null | undefined) => (ru ? r ?? e : e ?? r) ?? null;
type PSupplier = NonNullable<PItem['supplier']>;

/** The rows of one contact: number (copy; "Написать" only on wide, the phone docks it), map, delivery, the supplier's note. */
function contactRows(it: PItem, ru: boolean): string[] {
  const su = it.supplier;
  const chan = it.channel === 'whatsapp' ? 'WhatsApp' : it.channel === 'telegram' ? 'Telegram' : it.channel === 'phone' ? (ru ? 'Телефон' : 'Phone') : null;
  const speaks = su?.lang === 'id' ? (ru ? 'пишут по-индонезийски' : 'writes in Indonesian') : su?.lang === 'en' ? (ru ? 'пишут по-английски' : 'writes in English') : null;
  const contact = it.address ?? it.phone;
  const write = writeUrl(it);
  const rows: string[] = [];
  if (contact) rows.push(`<li><div class="row"><span class="disc">${ic(it.channel === 'phone' ? 'phone' : 'chat')}</span><span class="grow"><b>${h(it.channel === 'telegram' ? contact : prettyPhone(contact))}</b>${chan ? `<span>${h([chan, speaks].filter(Boolean).join(', '))}</span>` : ''}</span>${write ? `<a class="pill wr" href="${h(write)}"${NEWTAB}>${ru ? 'Написать' : 'Message'}</a>` : ''}<button class="round" type="button" data-copy="${h(contact)}" aria-label="${ru ? 'Скопировать' : 'Copy'}">${ic('copy')}</button></div></li>`);
  if (it.map_url && /^https?:\/\//.test(it.map_url)) rows.push(`<li><a class="row" href="${h(it.map_url)}"${NEWTAB}><span class="disc">${ic('pin')}</span><span class="grow"><b>${ru ? 'На карте' : 'On the map'}</b></span>${ic('out')}</a></li>`);
  if (su && (su.min_free_delivery != null || su.delivery_fee != null || pick(ru, su.delivery_note_ru, su.delivery_note_en))) {
    const head = su.min_free_delivery != null ? (ru ? `Бесплатно от ${money(su.min_free_delivery, su.currency, ru)}` : `Free from ${money(su.min_free_delivery, su.currency, ru)}`)
      : su.delivery_fee != null ? (ru ? `Доставка ${money(su.delivery_fee, su.currency, ru)}` : `Delivery ${money(su.delivery_fee, su.currency, ru)}`) : ru ? 'Доставка' : 'Delivery';
    const note = pick(ru, su.delivery_note_ru, su.delivery_note_en);
    rows.push(`<li><div class="row"><span class="disc">${ic('truck')}</span><span class="grow"><b>${h(head)}</b>${note ? `<span>${h(note)}</span>` : ''}</span></div></li>`);
  }
  const sNote = su ? pick(ru, su.note_ru, su.note_en) : null;
  if (sNote) rows.push(`<li><div class="row"><span class="disc">${ic('info')}</span><span class="grow"><span>${h(sNote)}</span></span></div></li>`);
  return rows;
}
function pricesHead(su: PSupplier, ru: boolean): string {
  const noPrice = su.items.filter((i) => i.price == null).length;
  return ru ? `<b>${su.price_at ? `Цены от ${ddmm(su.price_at)}` : 'Цены'}</b> ${su.items.length} ${plRu(su.items.length, 'позиция', 'позиции', 'позиций')}${noPrice ? `, ${noPrice} без цены` : ''}`
    : `<b>${su.price_at ? `Prices of ${ddmm(su.price_at)}` : 'Prices'}</b> ${su.items.length} item${su.items.length === 1 ? '' : 's'}${noPrice ? `, ${noPrice} without a price` : ''}`;
}
function priceRows(su: PSupplier, items: PSupplier['items'], ru: boolean): string {
  return items.map((i) => {
    const unit = UNIT[i.unit]?.[ru ? 0 : 1] ?? i.unit;
    const pr = i.price != null ? `<span class="pr">${i.price_unsure ? '~' : ''}${h(money(i.price, su.currency, ru))}/${h(unit)}</span>` : `<span class="ask">${ru ? 'цену узнаём' : 'price on request'}</span>`;
    return `<li class="row"><span class="thumb s">${i.toy && TOY_RE.test(i.toy) ? toyImg(i.toy, 192) : ''}</span><span class="grow"><b>${h(pick(ru, i.name_ru, i.name_en) ?? i.name_id)}</b></span>${pr}</li>`;
  }).join('');
}
const FIRST_PRICES = 4;
/** A contact opened inline on the wide list page: its rows and the first prices as a 2×2 grid ("Все цены" → its own page). */
function details(it: PItem, ru: boolean, href: string): string {
  const rows = contactRows(it, ru);
  const su = it.supplier;
  let out = rows.length ? `<ul class="rows">${rows.join('')}</ul>` : '';
  if (su?.items.length) {
    const first = su.items.slice(0, FIRST_PRICES);
    out += `<p class="ph">${pricesHead(su, ru)}${su.items.length > first.length ? `<a class="all" href="${h(href)}">${ru ? 'Все цены' : 'All prices'}${ic('chev')}</a>` : ''}</p><ul class="rows items">${priceRows(su, first, ru)}</ul>`;
  }
  return out;
}

function listPage(env: Env, l: Row, p: Payload, lang: 'ru' | 'en'): Response {
  const ru = lang === 'ru';
  const s = sender(l, ru);
  const title = p.title ?? (ru ? 'Контакты' : 'Contacts');
  const dets = p.items.map((it) => details(it, ru, `/c/${l.token}/${it.key}${ru ? '' : '?lang=en'}`));
  const openAt = dets.findIndex(Boolean);
  const rows = p.items.map((it, k) => {
    const su = it.supplier;
    const n = su?.items.length ?? 0;
    const sub2 = !su ? null : ru ? `${n} ${plRu(n, 'позиция', 'позиции', 'позиций')}${su.price_at ? `, цены от ${ddmm(su.price_at)}` : ''}` : `${n} item${n === 1 ? '' : 's'}${su.price_at ? `, prices of ${ddmm(su.price_at)}` : ''}`;
    const det = dets[k];
    return `<li${k === openAt ? ' class="open"' : ''}><a class="row" href="/c/${h(l.token)}/${h(it.key)}${ru ? '' : '?lang=en'}"${det ? ' data-open' : ''}><span class="thumb">${toyImg(toysOf(it, 1)[0], 192)}</span><span class="grow"><b>${h(it.name)}</b>${it.subtitle ? `<span>${h(it.subtitle)}</span>` : ''}${sub2 ? `<span class="s2">${h(sub2)}</span>` : ''}</span>${ic('chev')}</a>${det ? `<div class="det">${det}</div>` : ''}</li>`;
  }).join('');
  // Up to three big toys, two per supplier first (the phone shows the first two, the wide page all three).
  const big: string[] = [];
  for (const n of [2, 3]) for (const it of p.items) for (const t of it.supplier ? toysOf(it, n) : []) if (!big.includes(t) && big.length < 3) big.push(t);
  const css = `${s.css}
.from{display:flex;align-items:center;gap:14px;margin:14px 0 22px}.from b{display:block;font-size:20px;font-weight:700;letter-spacing:-.03em}.from span{color:var(--muted);font-size:15px}
.note{margin:22px 0 8px;padding:16px 20px;border-radius:22px;background:var(--paper);font-size:19px;line-height:1.3;letter-spacing:-.02em;max-width:94%}.rows{margin-top:22px}
.toys{position:relative;display:flex;justify-content:space-around;align-items:flex-end;margin:20px 0 6px;min-height:200px}.toys img{width:44%;max-width:200px;height:auto;filter:drop-shadow(0 26px 18px rgba(40,36,10,.28))}
.toys img:first-child{transform:rotate(-8deg)}.toys img:nth-child(2){transform:rotate(10deg) translateY(-14px)}.toys img:nth-child(3){display:none}.toys .sticker{right:0;top:-10px}
.hint{text-align:center;color:var(--muted);margin:24px 0 0;font-size:15px}
@media (min-width:1024px){main.two{grid-template-rows:auto 1fr}.lc{grid-column:1;grid-row:1}.two .rc{grid-row:1/3}.toys{grid-column:1;grid-row:2;align-self:start}.hint,.dock{display:none}
.from{gap:12px;margin:14px 0 22px}.from .av{width:48px;height:48px}.from b{font-size:18px;font-weight:600;letter-spacing:-.022em}
.note{margin:26px 0 0;max-width:470px;padding:12px 16px 13px;border-radius:22px 22px 22px 6px;font-weight:500;line-height:1.32}
.toys{display:block;margin:6px 0 0;min-height:0;aspect-ratio:560/340}.toys img{position:absolute;max-width:none;filter:drop-shadow(0 30px 22px rgba(58,54,0,.32))}
.toys img:nth-child(1){left:.5%;top:24%;width:40%;transform:rotate(-8deg)}.toys img:nth-child(2){left:38%;top:36%;width:35%;transform:rotate(9deg)}.toys img:nth-child(3){display:block;left:72%;top:26%;width:27%;transform:rotate(-6deg)}
.toys .sticker{left:59%;top:1%;right:auto;width:112px;height:112px;font-size:18px;box-shadow:0 0 0 2.5px #151413,0 8px 16px rgba(0,0,0,.22)}
.rc>.rows{margin-top:0}.rc>.rows>li.open,.rc>.rows>li.open+li{border-top-color:transparent}.rc>.rows>li.open{background:var(--panel);border-radius:28px;padding:10px 16px 14px}
.rc>.rows>li>.row{gap:14px;padding:14px 16px;border-radius:28px}.rc>.rows>li.open>.row{padding:4px 0 10px;border-radius:0}.rc>.rows>li:not(.open)>.row[data-open]:hover{background:var(--panel)}
.rc>.rows>li>.row .thumb,.rc>.rows>li>.row .thumb img{width:58px;height:58px}.rc>.rows>li.open>.row .thumb,.rc>.rows>li.open>.row .thumb img{width:64px;height:64px}
.rc>.rows>li>.row .grow{display:block}.rc>.rows>li>.row .grow b{display:block;font-size:20px;line-height:1.2;letter-spacing:-.03em;margin-bottom:2px}.rc>.rows>li>.row .grow span{font-size:14px}
.rc>.rows>li>.row .grow span+.s2::before{content:" · "}.rc>.rows>li.open>.row .grow b{font-size:24px;font-weight:700;letter-spacing:-.037em}.rc>.rows>li.open>.row .s2{display:none}
.rc>.rows>li>.row[data-open]>.ic{width:20px;height:20px;transform:rotate(90deg)}.rc>.rows>li.open>.row[data-open]>.ic{transform:rotate(-90deg)}.rc>.rows>li.open>.det{display:block}}
@media (min-width:1024px) and (prefers-color-scheme:dark){.toys img{filter:drop-shadow(0 30px 22px rgba(0,0,0,.6))}.toys .sticker{box-shadow:0 8px 16px rgba(0,0,0,.4)}}`;
  const body = `<header class="top"><span class="logo" aria-hidden="true">hunt</span><a class="pill" href="${HUNT_URL}" target="_blank" rel="noopener noreferrer">${ru ? 'Что это' : 'What is it'}</a></header>
<main class="two"><div class="lc"><div class="from">${s.av}<div><b>${h(s.name ? (ru ? `${s.name} делится` : `${s.name} shares`) : ru ? 'Друг делится' : 'A friend shares')}</b><span>${ru ? 'из своего Hunt' : 'from their Hunt'} · ${h(fmtDay(p.created_at, ru))}</span></div></div>
<div class="word" aria-hidden="true">${h(title.split(/\s+/)[0])}</div>
<h1>${h(title)}</h1>
${p.note ? `<p class="note">«${h(p.note)}»</p>` : ''}</div>
<div class="rc"><ul class="rows">${rows || `<li class="row"><span class="grow"><span>${ru ? 'Здесь пока пусто' : 'Nothing here yet'}</span></span></li>`}</ul>${addBlock(env, l, p, ru, s.name)}</div>
${big.length ? `<div class="toys" aria-hidden="true">${big.map((t) => toyImg(t, 384)).join('')}<span class="sticker">${ru ? 'Сами берём' : 'We use them'}</span></div>` : ''}
<p class="hint">${ru ? 'Нет Hunt? Откройте контакт и скопируйте номер' : 'No Hunt? Open a contact and copy the number'}</p></main>
<div class="dock"><div><a class="pill fill" href="#add">${ic('plus')}${ru ? 'Добавить в Hunt' : 'Add to Hunt'}</a></div></div>
${sheet(env, l, p, ru, s.name)}`;
  return shell(lang, title, SCREEN[countryOf(l.region)] ?? null, css, body);
}

function itemPage(env: Env, l: Row, p: Payload, it: PItem, lang: 'ru' | 'en', only = false): Response {
  const ru = lang === 'ru';
  const s = sender(l, ru);
  const su = it.supplier;
  const rows = contactRows(it, ru);
  const prices = su?.items.length ? `<p class="ph">${pricesHead(su, ru)}</p><ul class="rows items">${priceRows(su, su.items, ru)}</ul>` : '';
  const hero = toysOf(it, 2);
  const write = writeUrl(it);
  const free = su?.min_free_delivery != null;
  const css = `${s.css}
.by{display:flex;align-items:center;gap:10px;font-weight:600;font-size:17px}.by .av{width:40px;height:40px;box-shadow:0 0 0 3px #fff}
.hero{position:relative;display:flex;justify-content:center;align-items:center;gap:4%;min-height:230px;margin:6px 0 4px}.hero img{width:46%;max-width:220px;height:auto;filter:drop-shadow(0 28px 18px rgba(40,36,10,.28))}
.hero img:first-child{transform:rotate(-10deg)}.hero img:nth-child(2){transform:rotate(12deg)}.hero .sticker{right:0;bottom:-16px}
.kick{margin:6px 0 16px;color:var(--muted);font-size:17px}.ph{margin:22px 0 2px;color:var(--muted)}.ph b{color:var(--ink);font-weight:700}
.items .row{padding:10px 0;min-height:56px}.items .grow b{font-size:18px;font-weight:600}.thumb.s,.thumb.s img{width:48px;height:48px}
.pr{font-weight:700;font-size:18px;white-space:nowrap;font-variant-numeric:tabular-nums}.ask{border-radius:999px;box-shadow:inset 0 0 0 1.5px var(--ink);padding:6px 12px;font-size:14px;white-space:nowrap}
@media (min-width:1024px){.lc{grid-column:1;grid-row:1;display:flex;flex-direction:column}.two .rc{grid-row:1}.dock{display:none}
.lc h1{order:1;margin-top:14px}.lc .kick{order:2;margin:16px 0 0;font-size:18px}.lc .nt{order:3;margin:24px 0 0;max-width:470px;padding:12px 16px 13px;border-radius:22px 22px 22px 6px;background:var(--paper);color:var(--ink);font-size:19px;font-weight:500;line-height:1.32;letter-spacing:-.02em}
.lc .hero{order:4;justify-content:flex-start;gap:2%;min-height:0;margin:36px 0 0}.lc .hero img{width:44%;max-width:250px;filter:drop-shadow(0 30px 22px rgba(58,54,0,.32))}.lc .hero .sticker{left:66%;right:auto;top:-10px;bottom:auto;width:112px;height:112px;font-size:16px;box-shadow:0 0 0 2.5px #151413,0 8px 16px rgba(0,0,0,.22)}
.pan{background:var(--panel);border-radius:28px;padding:4px 16px 14px}.pan>.rows:first-child{border-top:0}}
@media (min-width:1024px) and (prefers-color-scheme:dark){.lc .hero img{filter:drop-shadow(0 30px 22px rgba(0,0,0,.6))}.lc .hero .sticker{box-shadow:0 8px 16px rgba(0,0,0,.4)}}`;
  const body = `<header class="top">${only ? '<span class="logo" aria-hidden="true">hunt</span>' : `<a class="round" href="/c/${h(l.token)}${ru ? '' : '?lang=en'}" aria-label="${ru ? 'Назад' : 'Back'}">${ic('back')}</a>`}${s.name ? `<span class="by">${s.av}${h(ru ? `от ${genRu(s.name)}` : `from ${s.name}`)}</span>` : `<span class="by">${ru ? 'от друга' : 'from a friend'}</span>`}</header>
<main class="two"><div class="lc"><div class="word" aria-hidden="true">${h(String(it.name).split(/\s+/)[0])}</div>
<div class="hero" aria-hidden="true">${hero.map((t) => toyImg(t, 384)).join('')}${free ? `<span class="sticker">${ru ? 'Доставка бесплатно' : 'Free delivery'}</span>` : ''}</div>
<h1>${h(it.name)}</h1>${it.subtitle ? `<p class="kick">${h(it.subtitle)}</p>` : ''}
${only && p.note ? `<p class="kick nt">«${h(p.note)}»</p>` : ''}</div>
<div class="rc"><div${rows.length || prices ? ' class="pan"' : ''}><ul class="rows">${rows.join('')}</ul>${prices}</div>${addBlock(env, l, p, ru, s.name)}</div></main>
<div class="dock"><div><a class="pill fill" href="#add">${ic('plus')}${ru ? 'Добавить в Hunt' : 'Add to Hunt'}</a>${write ? `<a class="pill out" href="${h(write)}" target="_blank" rel="noopener noreferrer">${ru ? 'Написать' : 'Message'}</a>` : ''}</div></div>
${sheet(env, l, p, ru, s.name)}`;
  return shell(lang, it.name, SCREEN[countryOf(l.region)] ?? null, css, body);
}

function revokedPage(l: Row, lang: 'ru' | 'en'): Response {
  const ru = lang === 'ru';
  const name = l.sign ? firstName(l.display_name) : null;
  const head = ru ? 'Эту ссылку убрали' : name ? `${name} removed this link` : 'This link was removed'; // no gender guessed from a name
  const sub = ru ? `Контакты по ней больше не показываются. ${name ? `Попросите у ${genRu(name)} новую` : 'Попросите новую у того, кто её прислал'}`
    : `The contacts are no longer shown. ${name ? `Ask ${name} for a new one` : 'Ask whoever sent it for a new one'}`;
  const css = `.lock{display:block;width:62%;max-width:300px;height:auto;margin:70px auto 40px;filter:drop-shadow(0 30px 20px rgba(0,0,0,.18))}
h2{margin:0;font-size:40px;line-height:1.02;letter-spacing:-.045em;font-weight:500}.caret{display:inline-block;width:3px;height:.9em;margin-left:4px;vertical-align:-.08em;background:var(--ink);animation:blink 1s steps(1) infinite}
@keyframes blink{50%{opacity:0}}.sub{color:var(--muted);font-size:18px;margin:14px 0 0}.word{top:200px}
@media (min-width:1024px){main{max-width:640px;padding-bottom:0;text-align:center}.lock{width:260px;margin:40px auto 36px}h2{font-size:52px}.sub{font-size:19px;max-width:480px;margin:16px auto 0}
.word{top:180px;left:50%;transform:translateX(-50%);font-size:280px}.dock{position:static;padding:32px 20px 72px}.dock>div{justify-content:center}.dock .pill{flex:0 0 auto;padding:0 32px}}`;
  const body = `<header class="top"><span class="logo" aria-hidden="true">hunt</span><a class="pill" href="${HUNT_URL}" target="_blank" rel="noopener noreferrer">${ru ? 'Что это' : 'What is it'}</a></header>
<main><div class="word" aria-hidden="true">Hunt</div><img class="lock" src="/goods/lock-384.webp" alt="" decoding="async"><h2>${h(head)}<span class="caret" aria-hidden="true"></span></h2><p class="sub">${h(sub)}</p></main>
<div class="dock"><div><a class="pill fill" href="${HUNT_URL}" target="_blank" rel="noopener noreferrer">${ru ? 'Что такое Hunt' : 'What is Hunt'}</a></div></div>`;
  return shell(lang, ru ? 'Ссылку убрали' : 'Link removed', null, css, body, 410);
}

// ---------------------------------------------------------------- creating, revoking, consent

async function createLink(env: Env, sid: string, user: User, b: Row) {
  const raw = Array.isArray(b.items) ? b.items : null;
  if (!raw?.length || raw.length > MAX_ITEMS) throw new HttpError(400, 'bad_items', `items must be a list of 1..${MAX_ITEMS} contacts`);
  const title = clean(b.title, 80), note = clean(b.note, 300);
  for (const [k, v] of [['title', title], ['note', note]] as const) { const sn = v && sensitive(v); if (sn) throw new HttpError(400, 'sensitive', `${k}: ${sn}. Hunt never stores passport, ID or card numbers.`); }
  const refs = raw.map((x: any, i: number) => {
    const kind = x?.kind === 'house' ? 'house' : x?.kind === 'dir' ? 'dir' : null;
    const ref_id = typeof x?.ref_id === 'string' ? x.ref_id.slice(0, 60) : '';
    if (!kind || !ref_id) throw new HttpError(400, 'bad_items', `items[${i}]: kind (dir | house) and ref_id are required`);
    if (x.consent != null && !['ask', 'yes'].includes(x.consent)) throw new HttpError(400, 'bad_consent', `items[${i}]: consent must be ask, yes or null`);
    return { kind, ref_id, prices: x.prices === false || x.prices === 0 ? 0 : 1, phone: x.phone === false || x.phone === 0 ? 0 : 1, consent: (x.consent ?? null) as 'ask' | 'yes' | null };
  });
  const seen = new Set<string>();
  const uniq = refs.filter((r) => !seen.has(`${r.kind}:${r.ref_id}`) && !!seen.add(`${r.kind}:${r.ref_id}`));
  const DB = env.DB;
  const [dR, hR, sR] = await DB.batch<Row>([
    DB.prepare('SELECT * FROM directory WHERE search_id=?1 AND id IN (SELECT value FROM json_each(?2))').bind(sid, JSON.stringify(uniq.filter((r) => r.kind === 'dir').map((r) => r.ref_id))),
    DB.prepare('SELECT * FROM house_contacts WHERE search_id=?1 AND id IN (SELECT value FROM json_each(?2))').bind(sid, JSON.stringify(uniq.filter((r) => r.kind === 'house').map((r) => r.ref_id))),
    DB.prepare('SELECT dir_entry_id FROM suppliers WHERE search_id=? AND dir_entry_id IS NOT NULL').bind(sid),
  ]);
  const dirs = new Map((dR.results ?? []).map((d) => [d.id as string, d])), house = new Map((hR.results ?? []).map((d) => [d.id as string, d]));
  const suDirs = new Set((sR.results ?? []).map((x) => x.dir_entry_id as string));
  const id = rid('cl_'), token = newToken(), t = now();
  const items = uniq.map((r, i) => {
    const row = r.kind === 'house' ? house.get(r.ref_id) : dirs.get(r.ref_id);
    if (!row) throw new HttpError(404, 'no_entry', `${r.kind === 'house' ? 'House contact' : 'Directory entry'} ${r.ref_id} is not in this search`);
    const person = r.kind === 'house' ? true : isPerson(row, suDirs);
    if (person && r.phone && !r.consent) throw new HttpError(400, 'consent_required', `${row.name} is a private person: consent 'ask' or 'yes', or phone=false`);
    const consent = person && r.phone ? (r.consent === 'yes' ? 'yes' : 'asked') : null;
    return { id: rid('ci_'), kind: r.kind, ref_id: r.ref_id, prices: r.kind === 'dir' ? r.prices : 0, phone: r.phone, consent, sort: i, row };
  });
  await DB.batch([
    DB.prepare('INSERT INTO contact_links (id, token, search_id, created_by, title, note, sign, status, opens, adds, created_at) VALUES (?,?,?,?,?,?,?,?,0,0,?)')
      .bind(id, token, sid, user.id, title, note, b.sign === false || b.sign === 0 ? 0 : 1, 'active', t),
    ...items.map((x) => DB.prepare('INSERT INTO contact_link_items (id, link_id, kind, ref_id, prices, phone, consent, sort) VALUES (?,?,?,?,?,?,?,?)').bind(x.id, id, x.kind, x.ref_id, x.prices, x.phone, x.consent, x.sort)),
  ]);
  // "Ask" = the agent asks the person first (a draft for approval); the item stays off the page until consent is 'yes'.
  const me = firstName(user.display_name) ?? user.display_name;
  for (const x of items.filter((y) => y.consent === 'asked')) {
    const ch = x.row.channel ?? null, addr = x.row.address ?? null;
    const where = ch || addr ? ` (${[ch, addr].filter(Boolean).join(' ')})` : '';
    const text = user.lang === 'ru'
      ? `Спроси ${x.row.name}${where}, можно ли дать номер друзьям: ${me} делится контактами по ссылке`
      : `Ask ${x.row.name}${where} whether their number may go to friends: ${me} shares contacts by a link`;
    await event(env, sid, 'instruction', x.id, user.id, { name: user.display_name, kind: 'clink_consent', text, link_id: id, item_id: x.id, contact: x.row.name, channel: ch, address: addr, ref_kind: x.kind, ref_id: x.ref_id });
  }
  await event(env, sid, 'clink_created', id, user.id, { name: user.display_name, title, items: items.length, asked: items.filter((y) => y.consent === 'asked').length });
  return id;
}

async function setConsent(env: Env, sid: string, linkId: string, b: Row, actor: string) {
  await oneLink(env, sid, linkId);
  if (!['yes', 'no'].includes(b.consent)) throw new HttpError(400, 'bad_consent', 'consent must be yes or no');
  const r = await env.DB.prepare('UPDATE contact_link_items SET consent=? WHERE id=? AND link_id=?').bind(b.consent, String(b.item_id ?? ''), linkId).run();
  if (!r.meta.changes) throw new HttpError(404, 'no_item', `Item ${b.item_id} is not in this link`);
  await event(env, sid, 'clink_consent', String(b.item_id), actor, { link_id: linkId, item_id: b.item_id, consent: b.consent });
}

const viewOf = async (env: Env, sid: string, id: string) => (await linksOf(env, sid)).find((x) => x.id === id) ?? null;

// ---------------------------------------------------------------- reading a link from any Hunt server, importing it

class Revoked extends Error { constructor(public fromName: string | null) { super('revoked'); } }
const revokedResponse = (e: Revoked) => json({ error: 'revoked', message: 'This link was revoked', from: { name: e.fromName } }, 410);

/** https://<host>/c/<token> from what a person pasted (".json", "/<item>", a query or no scheme are fine). */
export function canonicalUrl(raw: unknown): { origin: string; token: string; url: string } | null {
  let s = typeof raw === 'string' ? raw.trim().slice(0, 500) : '';
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  const m = u.pathname.match(/^\/c\/([a-z0-9]{10,40})(?:\.json|\/[^/]*)?\/?$/);
  if (!m || u.username || u.password) return null;
  return { origin: u.origin, token: m[1], url: `${u.origin}/c/${m[1]}` };
}

/** The payload of a link: this server's own rows, or another server's JSON (SSRF guard, 8 s, 1 MB, strict shape). */
async function fetchLink(env: Env, raw: unknown, timeoutMs = 8000): Promise<{ c: { origin: string; token: string; url: string }; p: Payload; local: boolean }> {
  const c = canonicalUrl(raw);
  if (!c) throw new HttpError(400, 'bad_url', 'url must be a Hunt contact link: https://<host>/c/<token>');
  if (c.origin === new URL(env.PUBLIC_URL).origin) {
    const l = await linkByToken(env, c.token);
    if (!l) throw new HttpError(404, 'no_link', 'No such contact link');
    if (l.status !== 'active') throw new Revoked(l.sign ? firstName(l.display_name) : null);
    return { c, p: await payload(env, l), local: true };
  }
  const r = await safeJsonFetch(`${c.url}.json`, { timeoutMs });
  if (!r.ok) throw new HttpError(r.fail === '404' ? 404 : 502, r.fail === '404' ? 'no_link' : 'link_unreachable', `Could not read the link (${r.fail})`);
  if (r.status === 404) throw new HttpError(404, 'no_link', 'No such contact link');
  if (r.status === 410) throw new Revoked(clean((r.data as any)?.from?.name, 60));
  if (r.status !== 200) throw new HttpError(502, 'link_unreachable', `The link answered ${r.status}`);
  return { c, p: validatePayload(r.data, c), local: false };
}

const bad = (why: string) => new HttpError(502, 'bad_link', `The link did not answer with a Hunt contact list (${why})`);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Another server's payload, strictly: known keys only, strings trimmed and capped, numbers finite, lists capped. */
export function validatePayload(d: any, c: { origin: string; token: string; url: string }): Payload {
  if (!d || typeof d !== 'object' || d.v !== 1) throw bad('version');
  if (!Array.isArray(d.items) || d.items.length > MAX_PAYLOAD_ITEMS) throw bad('items');
  const keys = new Set<string>();
  const animal = clean(d.from?.animal, 300);
  const items = d.items.map((x: any, i: number) => {
    if (!x || typeof x !== 'object') throw bad(`items[${i}]`);
    const key = clean(x.key, 44), name = clean(x.name, 80);
    if (!key || !KEY_RE.test(key) || keys.has(key) || !name) throw bad(`items[${i}].key/name`);
    keys.add(key);
    const channel = typeof x.channel === 'string' && DIR_CHANNELS.includes(x.channel) ? x.channel : null;
    const map = clean(x.map_url, 400);
    const sub = clean(x.subtitle, 120);
    let supplier: any = null;
    if (x.supplier != null) {
      const s = x.supplier;
      if (typeof s !== 'object' || !Array.isArray(s.items) || s.items.length > MAX_SUPPLIER_ITEMS) throw bad(`items[${i}].supplier`);
      const sname = clean(s.name, 80);
      if (!sname) throw bad(`items[${i}].supplier.name`);
      let its: ReturnType<typeof parseImport> = [];
      try { if (s.items.length) its = parseImport(s.items.map((y: any) => (y && typeof y === 'object' ? { ...y, top: null, sort: null, hidden: false } : y)), null); } catch (e) { throw bad(`items[${i}].supplier.items: ${(e as Error).message}`); }
      const amt = (v: unknown) => (isNum(v, 0, 1e9) ? Math.round(v as number) : null);
      const hours = clean(s.hours, 11);
      supplier = {
        name: sname, kind: KINDS.includes(s.kind) ? s.kind : 'other', hours: hours && parseHours(hours) ? hours : null,
        min_free_delivery: amt(s.min_free_delivery), delivery_fee: amt(s.delivery_fee),
        delivery_note_ru: clean(s.delivery_note_ru, 200), delivery_note_en: clean(s.delivery_note_en, 200), note_ru: clean(s.note_ru, 200), note_en: clean(s.note_en, 200),
        lang: s.lang === 'en' ? 'en' : 'id', currency: typeof s.currency === 'string' && /^[A-Z]{3}$/.test(s.currency) ? s.currency : 'USD',
        price_at: typeof s.price_at === 'string' && DAY_RE.test(s.price_at) ? s.price_at : null,
        items: its.filter((y) => !sensitive(`${y.name_id} ${y.name_ru ?? ''} ${y.name_en ?? ''}`)).map((y) => ({
          name_id: y.name_id, name_ru: y.name_ru ?? y.name_en ?? y.name_id, name_en: y.name_en ?? y.name_id, grp: y.grp ?? 'other', unit: y.unit ?? 'kg', step: y.step ?? (y.unit === 'kg' || !y.unit ? 0.5 : 1),
          price: y.price, price_unsure: !!y.price_unsure, by_request: !!y.by_request, price_at: y.price_at, toy: y.toy, top: null as number | null })),
      };
    }
    return {
      key, name, subtitle: sub && !sensitive(sub) ? sub : null, grp: typeof x.grp === 'string' && /^[a-z0-9_]{1,30}$/.test(x.grp) ? x.grp : 'services',
      icon: typeof x.icon === 'string' && /^[a-z0-9-]{1,30}$/.test(x.icon) ? x.icon : null, person: x.person === true,
      channel, address: clean(x.address, 80), phone: clean(x.phone, 40), map_url: map && /^https?:\/\/\S+$/i.test(map) ? map : null,
      lat: isNum(x.lat, -90, 90) ? x.lat : null, lng: isNum(x.lng, -180, 180) ? x.lng : null, supplier,
    };
  }).filter((x: any) => !sensitive(x.name));
  return {
    v: 1, token: c.token, url: c.url, title: clean(d.title, 80), note: clean(d.note, 300), created_at: typeof d.created_at === 'string' && !Number.isNaN(Date.parse(d.created_at)) ? d.created_at.slice(0, 30) : now(),
    from: { name: clean(d.from?.name, 60), animal: animal && animal.startsWith(`${c.origin}/`) ? animal : null }, items,
  } as Payload;
}

interface Existing { dirs: Row[]; sups: Row[] }
async function existingOf(env: Env, sid: string): Promise<Existing> {
  const DB = env.DB;
  const [d, s] = await DB.batch<Row>([
    DB.prepare('SELECT id, grp, name, channel, address, phone FROM directory WHERE search_id=?').bind(sid),
    DB.prepare('SELECT s.id, s.name, s.dir_entry_id, (SELECT MAX(price_at) FROM supplier_items WHERE supplier_id=s.id) price_at FROM suppliers s WHERE s.search_id=?').bind(sid),
  ]);
  return { dirs: d.results ?? [], sups: s.results ?? [] };
}
const localGrp = (g: string) => (DIR_GROUPS.includes(g) ? g : 'services');
const telOf = (x: { channel?: string | null; address?: string | null; phone?: string | null }) => {
  const d = digits(x.phone) || (x.channel === 'whatsapp' || x.channel === 'phone' ? digits(x.address) : '');
  return d.length >= 6 ? d : '';
};
const lc = (s: unknown) => String(s ?? '').trim().toLowerCase();

/** The entry of this search that is the same contact: same number (digits), same Telegram handle, or the same name in the same group. */
function matchOf(it: PItem, ex: Existing) {
  const tel = telOf(it), tg = it.channel === 'telegram' && it.address ? lc(it.address).replace(/^@/, '') : '';
  const d = ex.dirs.find((x) => (tel && telOf(x) === tel) || (tg && x.channel === 'telegram' && lc(x.address).replace(/^@/, '') === tg))
    ?? ex.dirs.find((x) => lc(x.name) === lc(it.name) && x.grp === localGrp(it.grp));
  const su = d ? ex.sups.find((s) => s.dir_entry_id === d.id) : null;
  const su2 = su ?? (it.supplier ? ex.sups.find((s) => lc(s.name) === lc(it.supplier!.name)) : null);
  return { key: it.key, dir_id: (d?.id as string) ?? null, supplier_id: (su2?.id as string) ?? null, price_at: (su2?.price_at as string) ?? null };
}

async function preview(env: Env, sid: string, url: unknown) {
  const { p } = await fetchLink(env, url);
  const ex = await existingOf(env, sid);
  return { link: p, match: p.items.map((it) => matchOf(it, ex)) };
}

const ITEM_COLS = ['name_id', 'name_ru', 'name_en', 'grp', 'unit', 'step', 'price', 'price_unsure', 'by_request', 'price_at', 'toy', 'sort'];
const J = (k: string) => `json_extract(j.value,'$.${k}')`;

/**
 * Adds the link's contacts to this search: new directory rows (and with prices a supplier + its items), existing suppliers get
 * the prices that are newer than theirs (price history like the catalog import). Then tells the link's server how many came.
 */
export async function importLink(env: Env, sid: string, actor: { id: string; name: string }, url: unknown, withPrices: boolean, skip: unknown) {
  const { c, p, local } = await fetchLink(env, url);
  const skipSet = new Set(Array.isArray(skip) ? skip.filter((x) => typeof x === 'string') : []);
  const ex = await existingOf(env, sid);
  const DB = env.DB, t = now();
  const stmts: D1PreparedStatement[] = [];
  const priceStmt = new Map<number, string>(); // index of the UPDATE statement → entry key
  const entries: { key: string; status: 'added' | 'updated' | 'same' | 'skipped'; dir_id: string | null; supplier_id: string | null }[] = [];
  let added = 0;
  const itemsJson = (its: NonNullable<PItem['supplier']>['items']) => JSON.stringify(its.map((y, i) => ({ ...y, id: rid('si_'), price_unsure: y.price_unsure ? 1 : 0, by_request: y.by_request ? 1 : 0, sort: i })));
  const insertItems = (suId: string, data: string) => DB.prepare(`INSERT OR IGNORE INTO supplier_items (id, supplier_id, name_id, name_ru, name_en, grp, unit, step, price, price_unsure, by_request, price_at, toy, top, fav, sort, hidden, created_at, updated_at)
    SELECT ${J('id')}, ?2, ${J('name_id')}, ${J('name_ru')}, ${J('name_en')}, ${J('grp')}, ${J('unit')}, ${J('step')}, ${J('price')}, ${J('price_unsure')}, ${J('by_request')}, ${J('price_at')}, ${J('toy')}, NULL, 0, ${J('sort')}, 0, ?3, ?3 FROM json_each(?1) j`).bind(data, suId, t);
  const newSupplier = (dirId: string, it: PItem, s: NonNullable<PItem['supplier']>) => {
    const id = rid('su_');
    const ch = it.channel && SU_CHANNELS.includes(it.channel) ? it.channel : null;
    stmts.push(DB.prepare(`INSERT INTO suppliers (id, search_id, dir_entry_id, name, kind, channel, address, hours, min_free_delivery, delivery_fee, delivery_note_ru, delivery_note_en, note_ru, note_en, lang, currency, sort, hidden, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,?)`).bind(id, sid, dirId, s.name, s.kind, ch, it.address ?? it.phone ?? null, s.hours, s.min_free_delivery, s.delivery_fee,
      s.delivery_note_ru, s.delivery_note_en, s.note_ru, s.note_en, s.lang, s.currency, t, t));
    if (s.items.length) stmts.push(insertItems(id, itemsJson(s.items)));
    return id;
  };
  for (const it of p.items) {
    if (skipSet.has(it.key)) { entries.push({ key: it.key, status: 'skipped', dir_id: null, supplier_id: null }); continue; }
    const m = matchOf(it, ex);
    const s = withPrices ? it.supplier : null;
    if (m.dir_id) {
      let status: 'updated' | 'same' = 'same', suId = m.supplier_id;
      if (s && !suId) { suId = newSupplier(m.dir_id, it, s); ex.sups.push({ id: suId, name: s.name, dir_entry_id: m.dir_id, price_at: s.price_at }); status = 'updated'; }
      else if (s && suId && s.items.length) {
        // Only prices newer than ours: the history row first (old → new), then the price; items we lack are added.
        const data = itemsJson(s.items);
        const NEWER = `${J('price')} IS NOT NULL AND ${J('price_at')} IS NOT NULL`;
        stmts.push(DB.prepare(`INSERT INTO supplier_prices (item_id, old_price, new_price, at) SELECT i.id, i.price, ${J('price')}, ?3 FROM json_each(?1) j
          JOIN supplier_items i ON i.supplier_id=?2 AND i.name_id=${J('name_id')} WHERE ${NEWER} AND (i.price_at IS NULL OR ${J('price_at')} > i.price_at) AND i.price IS NOT ${J('price')}`).bind(data, suId, t));
        priceStmt.set(stmts.length, it.key);
        stmts.push(DB.prepare(`UPDATE supplier_items SET price=j.price, price_unsure=j.price_unsure, price_at=j.price_at, updated_at=?3
          FROM (SELECT ${ITEM_COLS.map((k) => `${J(k)} ${k}`).join(', ')} FROM json_each(?1) j WHERE ${NEWER}) j
          WHERE supplier_items.supplier_id=?2 AND supplier_items.name_id=j.name_id AND (supplier_items.price_at IS NULL OR j.price_at > supplier_items.price_at)`).bind(data, suId, t));
        stmts.push(insertItems(suId, data));
      }
      entries.push({ key: it.key, status, dir_id: m.dir_id, supplier_id: suId });
      continue;
    }
    const did = rid('dr_');
    const channel = it.channel && DIR_CHANNELS.includes(it.channel) ? it.channel : null;
    const address = it.address ? normAddr(channel === 'telegram' ? 'telegram' : 'phone', it.address) : null;
    const phone = it.phone ? normAddr('phone', it.phone) : channel === 'whatsapp' || channel === 'phone' ? address : null;
    const grp = localGrp(it.grp);
    stmts.push(DB.prepare(`INSERT INTO directory (id, search_id, grp, name, subtitle, channel, address, phone, map_url, lat, lng, icon, sort, created_by, updated_at, person) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?)`)
      .bind(did, sid, grp, it.name, it.subtitle, channel, address, phone, it.map_url, it.lat, it.lng, it.icon, actor.id, t, it.person ? 1 : 0));
    stmts.push(DB.prepare('INSERT INTO events (search_id, kind, ref, actor, data, at) VALUES (?,?,?,?,?,?)').bind(sid, 'directory', did, actor.id, JSON.stringify({ name: it.name, grp, from_link: c.url }), t));
    const suId = s ? newSupplier(did, it, s) : null;
    ex.dirs.push({ id: did, grp, name: it.name, channel, address, phone });
    if (suId && s) ex.sups.push({ id: suId, name: s.name, dir_entry_id: did, price_at: s.price_at });
    entries.push({ key: it.key, status: 'added', dir_id: did, supplier_id: suId });
    added++;
  }
  const res = stmts.length ? await DB.batch(stmts) : [];
  for (const [i, key] of priceStmt) if (res[i]?.meta?.changes) { const e = entries.find((x) => x.key === key); if (e) e.status = 'updated'; }
  const updated = entries.filter((e) => e.status === 'updated').length;
  if (added || updated) await event(env, sid, 'clink_imported', null, actor.id, { name: actor.name, from: p.from.name, title: p.title, url: c.url, added, updated });
  if (added) {
    if (local) await DB.prepare("UPDATE contact_links SET adds=adds+? WHERE token=? AND status='active'").bind(added, c.token).run();
    else await safeJsonFetch(`${c.url}/added`, { method: 'POST', body: { n: added }, timeoutMs: 3000 }).catch(() => null); // best effort
  }
  return { ok: true, added, updated, entries };
}

// ---------------------------------------------------------------- Mini App: /app/api/clink-create, clinks, clink-revoke, clink-preview, clink-import

export async function contactLinksApp(req: Request, env: Env, path: string, user: User): Promise<Response | null> {
  try {
    if (path === '/app/api/clinks' && req.method === 'GET') {
      const sid = new URL(req.url).searchParams.get('search_id') ?? '';
      await member(env, sid, user.id, VOTERS);
      return json({ links: await linksOf(env, sid) });
    }
    if (req.method !== 'POST') return null;
    if (path === '/app/api/clink-create') {
      const b = await body(req);
      await member(env, b.search_id, user.id, VOTERS);
      await rateLimit(env, 'clink', user.id, 30);
      const id = await createLink(env, String(b.search_id), user, b);
      return json({ ok: true, link: await viewOf(env, String(b.search_id), id) });
    }
    if (path === '/app/api/clink-revoke') {
      const b = await body(req);
      const l = await env.DB.prepare('SELECT l.id, l.search_id, l.created_by, m.role FROM contact_links l JOIN members m ON m.search_id=l.search_id AND m.user_id=? WHERE l.id=?').bind(user.id, String(b.id ?? '')).first<Row>();
      if (!l) throw new HttpError(404, 'no_link');
      if (l.created_by !== user.id && l.role !== 'owner') throw new HttpError(403, 'not_yours', 'Only who made the link or the owner can revoke it');
      await env.DB.prepare("UPDATE contact_links SET status='revoked', revoked_at=? WHERE id=? AND status='active'").bind(now(), l.id).run();
      await event(env, l.search_id, 'clink_revoked', l.id, user.id, { name: user.display_name });
      return json({ ok: true });
    }
    if (path === '/app/api/clink-preview') {
      const b = await body(req);
      await member(env, b.search_id, user.id, VOTERS);
      await rateLimit(env, 'clink-fetch', user.id, 60);
      return json(await preview(env, String(b.search_id), b.url));
    }
    if (path === '/app/api/clink-import') {
      const b = await body(req);
      await member(env, b.search_id, user.id, VOTERS);
      await rateLimit(env, 'clink-fetch', user.id, 60);
      return json(await importLink(env, String(b.search_id), { id: user.id, name: user.display_name }, b.url, b.prices !== false, b.skip));
    }
  } catch (e) {
    if (e instanceof Revoked) return revokedResponse(e);
    throw e;
  }
  return null;
}

// ---------------------------------------------------------------- agent: /api/searches/:id/contact-links[/import | /:id/consent], POST creates

export async function contactLinksAgent(req: Request, env: Env, p: string[], s: { id: string }, user: User): Promise<Response | null> {
  const m = req.method;
  try {
    if (p.length === 4 && m === 'GET') return json({ links: await linksOf(env, s.id) });
    // A member asked the agent to share contacts: the same link as Контакты → Поделиться, signed by the token's owner.
    if (p.length === 4 && m === 'POST') {
      await rateLimit(env, 'clink', user.id, 30);
      const id = await createLink(env, s.id, user, await body(req));
      return json({ ok: true, link: await viewOf(env, s.id, id) });
    }
    if (p.length === 5 && p[4] === 'import' && m === 'POST') {
      const b = await body(req);
      await rateLimit(env, 'clink-fetch', user.id, 60);
      return json(await importLink(env, s.id, { id: 'agent', name: 'agent' }, b.url, b.prices !== false, b.skip));
    }
    if (p.length === 6 && p[5] === 'consent' && m === 'POST') {
      await setConsent(env, s.id, p[4], await body(req), 'agent');
      return json({ ok: true, link: await viewOf(env, s.id, p[4]) });
    }
  } catch (e) {
    if (e instanceof Revoked) return revokedResponse(e);
    throw e;
  }
  return null;
}

// ---------------------------------------------------------------- deep links and the bot

/** startapp c_<token> (this server) or ci_<id> (a foreign link kept a day in KV) → { url } for the Mini App's add screen. */
export async function pendingClink(env: Env, l: string | null): Promise<{ url: string } | null> {
  if (!l) return null;
  let m = l.match(/^c_([a-z0-9]{10,40})$/);
  if (m) return { url: `${env.PUBLIC_URL}/c/${m[1]}` };
  m = l.match(/^ci_([a-z0-9]{8,30})$/);
  if (!m) return null;
  const url = await env.PHOTOS_KV.get(`clink:${m[1]}`);
  const c = canonicalUrl(url);
  return c ? { url: c.url } : null;
}

/** The first Hunt contact link in a message (text or a text link), any host. */
export function clinkInMessage(msg: any): string | null {
  const urls = [String(msg?.text ?? msg?.caption ?? ''), ...((msg?.entities ?? msg?.caption_entities ?? []) as any[]).filter((e) => e?.type === 'text_link').map((e) => String(e.url ?? ''))];
  for (const s of urls) {
    const m = s.match(/(?:https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\/c\/[a-z0-9]{10,40}(?![a-z0-9])/i) ?? s.match(/https?:\/\/[^\s/]+\/c\/[a-z0-9]{10,40}(?![a-z0-9])/i);
    if (m) { const c = canonicalUrl(m[0]); if (c) return c.url; }
  }
  return null;
}

/** The bot's answer to a member who sent a contact link: who shares what and the button into the Mini App's add screen. */
export async function clinkReply(env: Env, url: string): Promise<{ startapp: string; from: string | null; title: string | null; revoked: boolean } | null> {
  const c = canonicalUrl(url);
  if (!c) return null;
  let startapp = `c_${c.token}`;
  if (c.origin !== new URL(env.PUBLIC_URL).origin) {
    const id = newToken().slice(0, 12);
    await kvBudget(env, 1, 900);
    await env.PHOTOS_KV.put(`clink:${id}`, c.url, { expirationTtl: 86400 });
    startapp = `ci_${id}`;
  }
  try {
    const { p } = await fetchLink(env, c.url, 5000);
    return { startapp, from: p.from.name, title: p.title, revoked: false };
  } catch (e) {
    if (e instanceof Revoked) return { startapp, from: e.fromName, title: null, revoked: true };
    return { startapp, from: null, title: null, revoked: false };
  }
}

