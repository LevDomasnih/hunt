// The demo without sign-in: an invented project recorded by scripts/make-demo.mjs, played back in this browser only. Nothing is sent anywhere.
let data = null;
const on = () => { try { return sessionStorage.getItem('hunt.demo') === '1'; } catch { return false; } };
export const demoOn = on();
export function demoStart() { try { sessionStorage.setItem('hunt.demo', '1'); } catch { /* private window */ } location.hash = ''; location.reload(); }
export function demoStop() { try { sessionStorage.removeItem('hunt.demo'); } catch { /* ok */ } location.hash = ''; location.reload(); }
async function get() {
  if (data) return data;
  const txt = await (await fetch(`/demo-home/demo${/^ru|^uk|^be|^kk/i.test(navigator.language) ? '' : '.en'}.json`)).text();
  // Every date moves by the same number of days, so "tomorrow" in the recording is tomorrow now.
  const rec = JSON.parse(txt).day, today = new Date(Date.now() + 8 * 36e5).toISOString().slice(0, 10), by = Date.parse(today) - Date.parse(rec);
  const moved = by ? txt.replace(/\b20\d\d-\d\d-\d\d\b/g, (d) => new Date(Date.parse(d) + by).toISOString().slice(0, 10)) : txt;
  data = JSON.parse(moved);
  for (const s of [data.SR, data.HM, data.BG].filter(Boolean)) data['/app/api/desk?s=' + s].agent_seen_at = new Date(Date.now() - 3 * 6e4).toISOString();
  demoContacts(data);
  return data;
}
export const demoRegions = async () => (await get()).regions;
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
export async function demoApi(path, body) {
  const d = await get(), u = new URL(path, location.origin), q = u.searchParams;
  const copy = (x) => JSON.parse(JSON.stringify(x));
  // Access to conversations (access.js): invented, changes only here. sessionStorage hunt.demo.ac = JSON overrides for pictures.
  if (u.pathname.startsWith('/app/api/access')) {
    const st0 = d['/app/api/state?s=' + d.SR], day = new Date().toISOString();
    if (!d.ac) {
      let over: Bag = {};
      try { over = JSON.parse(sessionStorage.getItem('hunt.demo.ac') || '{}'); } catch { /* ok */ }
      d.ac = { bot: 'hunt_bot', sealed: true, connected: true, tg: { status: 'on', mode: 'new', extra: [] }, wa: { status: 'button' }, dropped: 2, retain_days: 30, purges: [], receipts: [], ai: null,
        contacts: st0.threads.map((x, i) => ({ id: x.contact_id, name: x.contact_name, channel: (st0.channels ?? []).find((c) => c.contact_id === x.contact_id)?.channel ?? 'whatsapp', n: [12, 4, 3, 2, 6][i % 5] })).slice(0, 3),
        log: [{ actor: st0.user.id, name: st0.user.display_name, via: 'app', day: day.slice(0, 10) }, { actor: 'o', name: 'Олег', via: 'app', day: day.slice(0, 10) }], ...over };
    }
    const ac = d.ac, what = u.pathname.slice('/app/api/access/'.length);
    if (!body) return copy(ac);
    if (what === 'set') { if (body.wa) ac.wa.status = body.wa; if (body.tg_mode) ac.tg.mode = body.tg_mode; if (body.cap && ac.ai) ac.ai.cap = body.cap; if (body.again) ac.tg = { status: 'off', mode: null, extra: [] }; return { ok: true }; }
    if (what === 'mute') { const c = ac.contacts.find((x) => x.id === body.contact_id); if (c) c.muted = body.on ? 1 : null; return { ok: true }; }
    if (what === 'revoke') {
      const n = ac.contacts.reduce((a, c) => a + c.n, 0);
      ac.receipts = [{ id: 'ar_demo', at: day, tg: ac.tg.status === 'off' ? 'off' : 'wait', wa: ac.wa.status === 'off' ? 'off' : 'done', data: body.data === false ? 'kept' : 'done', messages: n, copies: 'erased', sessions: 2, agents: 1 }];
      if (ac.tg.status !== 'off') ac.tg.status = 'revoking';
      ac.wa.status = 'off'; if (body.data !== false) { ac.contacts = []; ac.log = []; ac.dropped = 0; }
      return { ok: true, receipt: ac.receipts[0] };
    }
    return fail('demo');
  }
  if (u.pathname.startsWith('/app/api/clink')) return demoClinks(d, u, body, copy);
  if (!body) {
    if (u.pathname === '/app/api/afisha') return copy(d.afisha[q.get('day') ?? ''] ?? d.afisha['']);
    if (u.pathname === '/app/api/state' && !q.get('s')) return copy({ ...d['/app/api/state'], ...(q.get('l') ? {} : {}) });
    return d[path] ? copy(d[path]) : fail('demo', 404);
  }
  const st = (s) => d['/app/api/state?s=' + s];
  if (u.pathname === '/app/api/draft') {
    for (const s of [d.SR, d.HM]) {
      const x = st(s).drafts.find((y) => y.id === body.draft_id);
      if (!x) continue;
      st(s).drafts = st(s).drafts.filter((y) => y !== x);
      const th = d[`/app/api/thread?s=${s}&c=${x.contact_id}`];
      if (th) { th.drafts = []; if (body.action === 'send') th.messages.push({ id: 'demo' + Date.now(), at: new Date().toISOString(), channel: x.channel, direction: 'out', text: body.text ?? x.text, tr: body.text ? null : x.tr ?? th.messages.at(-1)?.tr ?? null }); }
    }
    return { ok: true };
  }
  if (u.pathname === '/app/api/order-line') {
    const sh = d['/app/api/shop?s=' + d.HM], K = sh.keys, b = sh.baskets[0], row = Object.values(sh.items).flat().find((a) => a[K.indexOf('id')] === body.item_id), v = (n) => row[K.indexOf(n)];
    if (b && row) {
      b.lines = b.lines.filter((l) => l.item_id !== body.item_id || body.qty > 0);
      const l = b.lines.find((x) => x.item_id === body.item_id);
      if (l) l.qty = body.qty; else if (body.qty > 0) b.lines.push({ item_id: body.item_id, qty: body.qty, by: sh.baskets[0].lines[0]?.by, unit: v('unit'), step: v('step'), toy: v('toy'), name_id: v('name_id'), name_ru: v('ru'), name_en: v('en'), price: v('price'), unsure: false });
      b.sum = b.lines.reduce((a, x) => a + (x.price ?? 0) * x.qty, 0);
      Object.assign(d['/app/api/orders?s=' + d.HM], { baskets: copy(sh.baskets) });
    }
    return copy({ suppliers: sh.suppliers, baskets: sh.baskets, active: sh.active, history: sh.history });
  }
  if (u.pathname === '/app/api/vote') { const s = st(d.SR); s.votes = s.votes.filter((x) => x.listing_id !== body.listing_id || x.user_id !== s.user.id).concat({ listing_id: body.listing_id, user_id: s.user.id, decision: body.decision, at: new Date().toISOString() }); return { ok: true }; }
  if (['/app/api/instruction', '/app/api/say', '/app/api/lang', '/app/api/event-feedback'].includes(u.pathname)) return { ok: true, status: 'translating' };
  return fail('demo');
}

// Contact links (app/home/clinks.ts): an invented directory for the home, three links and a friend's link to add. Changes only here.
const RU = () => /^ru|^uk|^be|^kk/i.test(navigator.language);
const DEMO_HOST = 'https://hunt.example';
function demoContacts(d) {
  const s = d.HM, st = d['/app/api/state?s=' + s], more = d['/app/api/state-more?s=' + s];
  if (!st || (st.directory ?? []).length || (more?.directory ?? []).length) return;
  const ru = RU(), day = (n) => new Date(Date.now() - n * 864e5).toISOString();
  const sups = [d['/app/api/orders?s=' + s], d['/app/api/shop?s=' + s]].map((x) => x?.suppliers?.[0]).filter(Boolean);
  const sup = sups[0];
  for (const x of sups) x.dir_entry_id = 'de_market';
  const e = (id, grp, name, subtitle, address, icon, sort) => ({ id, search_id: s, grp, name, subtitle, channel: 'whatsapp', address, phone: address, map_url: null, lat: null, lng: null, icon, sort, person: null, created_by: st.user.id, updated_at: day(9) });
  const dir = [
    e('de_market', 'food', sup?.name ?? (ru ? 'Рынок' : 'Market'), ru ? 'овощи, фрукты, вода, газ' : 'vegetables, fruit, water, gas', sup?.address ?? '+6281200000044', null, 1),
    e('de_fish', 'food', ru ? 'Рыбная лавка' : 'Fish stall', ru ? 'рыба, морепродукты' : 'fish and seafood', '+6281200000052', 'fish', 2),
    e('de_bikes', 'bikes', ru ? 'Прокат у Путу' : 'Putu rentals', ru ? 'байки на месяц' : 'scooters by the month', '+6281200000063', 'bike', 3),
    e('de_massage', 'services', ru ? 'Ника' : 'Nika', ru ? 'массаж на дом' : 'massage at home', '+6281200000085', 'hand-heart', 4),
  ];
  const hc = [{ id: 'hc_clean', search_id: s, name: ru ? 'Ваян' : 'Wayan', role: 'cleaning', channel: 'whatsapp', address: '+6281200000071', cost: 200000, currency: 'IDR', period: 'week', payer: 'us', schedule: null, note: null, contact_id: null }];
  for (const x of [st, more].filter(Boolean)) { x.directory = JSON.parse(JSON.stringify(dir)); if (!(x.house_contacts ?? []).length) x.house_contacts = JSON.parse(JSON.stringify(hc)); }
  st.pending_clink = { url: `${DEMO_HOST}/c/a9p3k2m7qz` };
  const it = (id, kind, ref_id, name, person, o = {}) => ({ id, kind, ref_id, name, person, prices: true, phone: true, consent: null, ...o });
  const link = (id, token, title, o) => ({ id, token, url: `${DEMO_HOST}/c/${token}`, title, note: null, sign: true, status: 'active', opens: 0, adds: 0, created_at: day(3), revoked_at: null, ...o });
  d.cl = [
    link('cl_demo_food', '7kq2m9xw4p', ru ? 'Наша еда в Унгасане' : 'Our food in Ungasan', { note: ru ? 'Берём тут фрукты, воду и рыбу каждую неделю. Цены как на рынке' : 'We get fruit, water and fish here every week. Market prices', opens: 5, adds: 2, created_at: day(1),
      items: [it('ci_d1', 'dir', 'de_market', dir[0].name, false), it('ci_d2', 'dir', 'de_fish', dir[1].name, false)] }),
    link('cl_demo_clean', 'w4x8p2n6qk', ru ? 'Ваян, уборка' : 'Wayan, cleaning', { items: [it('ci_d3', 'house', 'hc_clean', hc[0].name, true, { consent: 'asked' })] }),
    link('cl_demo_massage', 'm3t7z9b5rc', ru ? 'Ника, массаж' : 'Nika, massage', { status: 'revoked', revoked_at: day(2), opens: 3, adds: 1, created_at: day(6), items: [it('ci_d4', 'dir', 'de_massage', dir[3].name, true, { consent: 'yes' })] }),
  ];
  const goods = (n, at) => Array.from({ length: n }, (_, i) => ({ name_id: 'g' + i, name_ru: null, name_en: null, grp: null, unit: 'kg', step: 1, price: 10000, price_unsure: false, by_request: false, price_at: at, toy: null }));
  const sp = (name, kind, n, at) => ({ name, kind, hours: '08:00-20:00', min_free_delivery: 300000, delivery_fee: null, delivery_note_ru: null, delivery_note_en: null, note_ru: null, note_en: null, lang: 'id', currency: 'IDR', price_at: at, items: goods(n, at) });
  const pi = (key, name, subtitle, grp, supplier, person = false) => ({ key, name, subtitle, grp, icon: null, person, channel: 'whatsapp', address: '+6281200000099', phone: '+6281200000099', map_url: null, lat: null, lng: null, supplier });
  d.clPreview = {
    link: { v: 1, token: 'a9p3k2m7qz', url: `${DEMO_HOST}/c/a9p3k2m7qz`, title: ru ? 'Еда рядом с Бинджином' : 'Food near Bingin', note: ru ? 'Тут всё свежее и привозят в тот же день' : 'Everything is fresh and they deliver the same day', created_at: day(0),
      from: { name: ru ? 'Аня' : 'Anya', animal: `${location.origin}/toys/_generic/fox-192.webp` },
      items: [pi('ci_p1', ru ? 'Фруктовая лавка' : 'Fruit stall', ru ? 'фрукты и соки' : 'fruit and juice', 'food', sp(ru ? 'Фруктовая лавка' : 'Fruit stall', 'fruit', 64, day(6))),
        pi('ci_p2', dir[0].name, dir[0].subtitle, 'food', sp(dir[0].name, 'fruit', 102, day(6)))] },
    match: [{ key: 'ci_p1', dir_id: null, supplier_id: null, price_at: null }, { key: 'ci_p2', dir_id: 'de_market', supplier_id: sup?.id ?? null, price_at: day(20) }],
  };
}
function demoClinks(d, u, body, copy) {
  const what = u.pathname.slice('/app/api/'.length);
  d.cl ??= [];
  if (what === 'clinks') return { links: u.searchParams.get('search_id') === d.HM ? copy(d.cl) : [] };
  if (what === 'clink-preview') { if (!d.clPreview || !/\/c\/a9p3k2m7qz$/.test(body?.url ?? '')) fail('no_link', 404); return copy(d.clPreview); }
  if (what === 'clink-import') return { ok: true, added: 1, updated: 1, entries: [] };
  if (what === 'clink-revoke') { const k = d.cl.find((x) => x.id === body?.id); if (k) Object.assign(k, { status: 'revoked', revoked_at: new Date().toISOString() }); return { ok: true }; }
  if (what === 'clink-create') {
    const st = d['/app/api/state?s=' + body.search_id], hc = st?.house_contacts ?? [], dir = st?.directory ?? [];
    const token = Math.random().toString(36).slice(2, 12).padEnd(10, 'x');
    const link = { id: 'cl_' + token, token, url: `${DEMO_HOST}/c/${token}`, title: body.title, note: body.note, sign: !!body.sign, status: 'active', opens: 0, adds: 0, created_at: new Date().toISOString(), revoked_at: null,
      items: (body.items ?? []).map((x, i) => { const e = x.kind === 'house' ? hc.find((c) => c.id === x.ref_id) : dir.find((c) => c.id === x.ref_id); return { id: 'ci_' + token + i, kind: x.kind, ref_id: x.ref_id, name: e?.name ?? '?', person: x.kind === 'house' || x.consent != null || !x.phone, prices: !!x.prices, phone: !!x.phone, consent: x.consent === 'ask' ? 'asked' : x.consent }; }) };
    d.cl.unshift(link);
    return { ok: true, link: copy(link) };
  }
  return fail('demo');
}
