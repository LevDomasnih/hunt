#!/usr/bin/env node
// Contact links: create → the public JSON and page (no number with phone=0, asked people hidden until consent, hidden supplier
// items absent) → import into another search (added; a second import takes only newer prices, dedupes by number) → revoke → 410.
// Also the deep link (pending_clink) and the bot's answer to a forwarded link. Starts its own local server.
//   node scripts/test-contact-links.mjs   (HUNT_TEST_SERVER=node for the Node build)
import { createHash } from 'node:crypto';
import { fakeTelegram, localServer } from './local-server.mjs';

const TG = await fakeTelegram();
const srv = await localServer({ name: 'clinks', port: 8794, inspector: 9794, vars: { TG_BOT_TOKEN: '123:test', TG_API: TG.url } });
const { BASE, exec, rows } = srv;
let pass = 0, fail = 0;
const ok = (c, name, x = '') => { if (c) pass++; else { fail++; console.log(`FAIL ${name} ${JSON.stringify(x)?.slice(0, 500)}`); } };
const H = (t) => createHash('sha256').update(t).digest('hex'), T0 = '2026-01-01T00:00:00Z';

exec([
  ...[['ann', 201], ['bob', 202], ['cat', 203]].flatMap(([n, tg]) => [
    `INSERT INTO users (id, tg_user_id, display_name, lang, created_at) VALUES ('u_${n}', ${tg}, '${n === 'bob' ? 'Олег Тестов' : n}', 'ru', '${T0}')`,
    `INSERT INTO web_sessions (hash, id, user_id, device, created_at, last_at, expires_at) VALUES ('${H(`c-${n}`)}', 'ws_${n}', 'u_${n}', 'Chrome', '${T0}', '2099-01-01T00:00:00Z', '2099-01-02T00:00:00Z')`,
  ]),
  ...['ann', 'cat'].flatMap((n) => [
    `INSERT INTO hunters (user_id, is_admin, created_at) VALUES ('u_${n}', 0, '${T0}')`,
    `INSERT INTO tokens (hash, user_id, label, created_at) VALUES ('${H(`tok-${n}`)}', 'u_${n}', 'telegram', '${T0}')`,
  ]),
  `INSERT INTO searches (id, owner_id, title, region, brief, created_at, updated_at) VALUES ('s_a', 'u_ann', 'Bukit', 'bali/bukit', '{"budget_cap":30000000}', '${T0}', '${T0}')`,
  `INSERT INTO searches (id, owner_id, title, region, brief, created_at, updated_at) VALUES ('s_b', 'u_cat', 'Canggu', 'bali/canggu', '{}', '${T0}', '${T0}')`,
  `INSERT INTO members (search_id, user_id, role, animal) VALUES ('s_a', 'u_ann', 'owner', NULL), ('s_a', 'u_bob', 'member', 'gecko'), ('s_b', 'u_cat', 'owner', NULL)`,
  `INSERT INTO directory (id, search_id, grp, name, subtitle, channel, address, phone, sort, created_by, updated_at) VALUES
    ('dr_fruit', 's_a', 'food', 'Fruit Market', 'овощи, фрукты', 'whatsapp', '+62811000001', '+62811000001', 0, 'u_ann', '${T0}'),
    ('dr_nanny', 's_a', 'services', 'Ketut', 'няня', 'whatsapp', '+62811000002', '+62811000002', 0, 'u_ann', '${T0}'),
    ('dr_maid', 's_a', 'services', 'Wayan', 'стирка', 'whatsapp', '+62811000003', '+62811000003', 0, 'u_ann', '${T0}')`,
  `UPDATE directory SET person=1 WHERE id='dr_maid'`,
  `INSERT INTO house_contacts (id, search_id, name, role, cost, currency, period, channel, address, sort, updated_at) VALUES ('hc_clean', 's_a', 'Made', 'cleaning', 150000, 'IDR', 'visit', 'whatsapp', '+62811000004', 0, '${T0}')`,
  `INSERT INTO suppliers (id, search_id, dir_entry_id, name, kind, channel, address, min_free_delivery, lang, currency, sort, hidden, created_at, updated_at) VALUES ('su_f', 's_a', 'dr_fruit', 'Fruit Market', 'fruit', 'whatsapp', '+62811000001', 300000, 'id', 'IDR', 0, 0, '${T0}', '${T0}')`,
  `INSERT INTO supplier_items (id, supplier_id, name_id, name_ru, name_en, grp, unit, step, price, price_unsure, by_request, price_at, toy, fav, sort, hidden, created_at, updated_at) VALUES
    ('si_1', 'su_f', 'mangga', 'Манго', 'Mango', 'fruit', 'kg', 0.5, 15000, 0, 0, '2026-11-26', 'mango', 3, 0, 0, '${T0}', '${T0}'),
    ('si_2', 'su_f', 'air galon', 'Вода 19 л', 'Water 19 l', 'water', 'pcs', 1, NULL, 0, 1, '2026-11-26', 'water', 0, 1, 0, '${T0}', '${T0}'),
    ('si_3', 'su_f', 'rahasia', 'Скрытое', 'Hidden', 'other', 'pcs', 1, 5000, 0, 0, '2026-11-26', NULL, 0, 2, 1, '${T0}', '${T0}')`,
].join(';'));

const A = 'hunt_s=c-ann', B = 'hunt_s=c-bob', C = 'hunt_s=c-cat';
const post = async (path, b, cookie) => { const r = await fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE, cookie }, body: JSON.stringify(b) }); return { status: r.status, j: await r.json().catch(() => null) }; };
const get = async (path, cookie) => { const r = await fetch(BASE + path, { headers: cookie ? { cookie } : {} }); return { status: r.status, j: await r.json().catch(() => null) }; };
const agent = async (method, path, tok, b) => { const r = await fetch(BASE + path, { method, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, j: await r.json().catch(() => null) }; };
const page = async (path, lang = 'ru-RU,ru;q=0.9') => { const r = await fetch(BASE + path, { headers: { 'accept-language': lang } }); return { status: r.status, type: r.headers.get('content-type'), csp: r.headers.get('content-security-policy'), text: await r.text() }; };

try {
  await srv.start();

  // ---- create
  const items = [{ kind: 'dir', ref_id: 'dr_fruit' }, { kind: 'dir', ref_id: 'dr_nanny', phone: false }, { kind: 'dir', ref_id: 'dr_maid', consent: 'ask' }, { kind: 'house', ref_id: 'hc_clean', consent: 'yes' }];
  ok((await post('/app/api/clink-create', { search_id: 's_a', title: 'Наша еда', items: [{ kind: 'dir', ref_id: 'dr_maid' }] }, B)).j?.error === 'consent_required', 'a private person needs consent or no number');
  ok((await post('/app/api/clink-create', { search_id: 's_a', title: 'x', items }, C)).status === 403, 'a stranger cannot share');
  const cr = await post('/app/api/clink-create', { search_id: 's_a', title: 'Наша еда', note: 'Берём тут каждую неделю', sign: true, items }, B);
  const link = cr.j?.link;
  ok(cr.status === 200 && /^[a-z0-9]{16}$/.test(link?.token ?? '') && link.url === `${BASE}/c/${link.token}` && link.items.length === 4, 'bob creates a link', cr);
  const maid = link.items.find((i) => i.ref_id === 'dr_maid'), fruit = link.items.find((i) => i.ref_id === 'dr_fruit');
  ok(maid?.consent === 'asked' && maid.person === true && fruit?.person === false && fruit.consent === null, 'consent asked for the person, none for the business', link.items);
  const ins = rows("SELECT data FROM events WHERE kind='instruction'").map((r) => JSON.parse(r.data));
  ok(ins.length === 1 && ins[0].kind === 'clink_consent' && ins[0].link_id === link.id && ins[0].item_id === maid.id && ins[0].text.includes('Wayan'), 'an instruction for the agent: clink_consent with link_id and item_id', ins);
  ok((await get('/app/api/clinks?search_id=s_a', A)).j?.links?.[0]?.id === link.id, 'the owner sees the link in the list');

  // ---- the public JSON
  let r = await fetch(`${BASE}/c/${link.token}.json`);
  ok(r.headers.get('content-type')?.startsWith('application/json') && r.headers.get('access-control-allow-origin') === '*', 'JSON with CORS', [...r.headers]);
  let pj = await r.json();
  const byName = (p, n) => p.items.find((i) => i.name === n);
  ok(pj.v === 1 && pj.token === link.token && pj.title === 'Наша еда' && pj.from?.name === 'Олег' && /\/toys\/bali\/gecko-192\.webp$/.test(pj.from?.animal ?? ''), 'payload head, signed', { ...pj, items: undefined });
  ok(pj.items.length === 3 && !byName(pj, 'Wayan'), 'the asked person is hidden until consent', pj.items.map((i) => i.name));
  const nanny = byName(pj, 'Ketut');
  ok(nanny && nanny.phone === null && nanny.address === null && nanny.channel === null && nanny.person === true, 'phone=0: no number at all', nanny);
  const clean = byName(pj, 'Made');
  ok(clean?.phone === '+62811000004' && clean.grp === 'home' && clean.person === true, 'the cleaner with consent and her number', clean);
  const su = byName(pj, 'Fruit Market')?.supplier;
  ok(su?.items?.length === 2 && !su.items.some((i) => i.name_id === 'rahasia') && su.price_at === '2026-11-26' && su.min_free_delivery === 300000, 'the price list without hidden items', su);
  ok(!JSON.stringify(pj).includes('budget') && !JSON.stringify(pj).includes('fav'), 'nothing private in the payload');

  // ---- the page
  let pg = await page(`/c/${link.token}`);
  ok(pg.status === 200 && pg.type.startsWith('text/html') && pg.text.includes('Наша еда') && pg.text.includes('Олег делится') && pg.text.includes(`startapp=c_${link.token}`) && pg.csp?.includes("default-src 'none'"), 'the page (ru)', pg.text.slice(0, 300));
  ok(pg.text.includes('/goods/mango-192.webp') && pg.text.includes('#E8E35C'), 'goods toys and the region colour');
  ok(pg.text.includes('class="addw"') && pg.text.includes('<li class="open"><a class="row"') && pg.text.includes('data-open') && pg.text.includes('class="pill wr" href="https://wa.me/62811000001"') && pg.text.includes('@media (min-width:1024px)'),
    'the wide layout: the first contact opened inline, "Написать", the add block');
  ok((await page(`/c/${link.token}`, 'en-US,en;q=0.9,ru;q=0.5')).text.includes('Add to Hunt'), 'English when the browser prefers it');
  await page(`/c/${link.token}`);
  ok(rows(`SELECT opens FROM contact_links WHERE id='${link.id}'`)[0].opens === 1, 'opens: once per IP and day');
  pg = await page(`/c/${link.token}/${fruit.id}`);
  ok(pg.status === 200 && pg.text.includes('15 тыс/кг') && pg.text.includes('цену узнаём') && pg.text.includes('от Олега') && pg.text.includes('wa.me/62811000001'), 'the contact page', pg.text.slice(0, 200));
  ok((await page(`/c/${link.token}/${maid.id}`)).status === 404, 'the hidden person has no page');
  ok((await page('/c/zzzzzzzzzzzzzzzz')).status === 404, 'unknown token: 404');

  // ---- consent from the agent
  const cs = await agent('POST', `/api/searches/s_a/contact-links/${link.id}/consent`, 'tok-ann', { item_id: maid.id, consent: 'yes' });
  ok(cs.status === 200 && cs.j?.link?.items?.find((i) => i.id === maid.id)?.consent === 'yes', 'the agent records the consent', cs);
  pj = await (await fetch(`${BASE}/c/${link.token}.json`)).json();
  ok(byName(pj, 'Wayan')?.phone === '+62811000003', 'after consent the person shows with the number');
  ok((await agent('GET', '/api/searches/s_a/contact-links', 'tok-ann')).j?.links?.length === 1, 'the agent lists the links');
  const ac = await agent('POST', '/api/searches/s_a/contact-links', 'tok-ann', { title: 'Фрукты', items: [{ kind: 'dir', ref_id: 'dr_fruit', prices: true, phone: true }] });
  ok(ac.status === 200 && ac.j?.link?.token && ac.j.link.items?.[0]?.visible === true && ac.j.link.status === 'active', 'the agent creates a link for a member', ac.j);
  const ap = await agent('POST', '/api/searches/s_a/contact-links', 'tok-ann', { title: 'Стирка', items: [{ kind: 'dir', ref_id: 'dr_maid', prices: false, phone: true }] });
  ok(ap.status === 400 && ap.j?.error === 'consent_required', 'the agent cannot share a person with the number without consent', ap.j);

  // ---- deep link and the bot
  const st = (await get(`/app/api/state?l=c_${link.token}`, C)).j;
  ok(st?.pending_clink?.url === `${BASE}/c/${link.token}`, 'startapp c_<token> → pending_clink', st?.pending_clink);
  TG.clear();
  await fetch(`${BASE}/tg/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook' },
    body: JSON.stringify({ update_id: 1, message: { message_id: 5, from: { id: 203, first_name: 'cat' }, chat: { id: 203, type: 'private' }, date: 1, text: `глянь ${BASE}/c/${link.token}` } }) });
  const bm = TG.to(203).at(-1)?.params;
  ok(bm && String(bm.text).includes('Олег делится контактами: Наша еда') && JSON.stringify(bm.reply_markup).includes(`startapp=c_${link.token}`), 'the bot answers a forwarded link with the button', bm);

  // ---- import into another search
  const pv = await post('/app/api/clink-preview', { search_id: 's_b', url: `${BASE}/c/${link.token}/${fruit.id}?x=1` }, C);
  ok(pv.status === 200 && pv.j?.link?.items?.length === 4 && pv.j.match.every((m) => m.dir_id === null), 'preview: nothing matches yet', pv.j?.match);
  let im = await post('/app/api/clink-import', { search_id: 's_b', url: `${BASE}/c/${link.token}`, prices: true }, C);
  ok(im.status === 200 && im.j?.added === 4 && im.j.updated === 0, 'import adds four', im.j);
  const dirB = () => rows("SELECT * FROM directory WHERE search_id='s_b' ORDER BY name");
  ok(dirB().length === 4 && dirB().find((d) => d.name === 'Ketut')?.phone === null && dirB().find((d) => d.name === 'Wayan')?.person === 1 && dirB().every((d) => d.created_by === 'u_cat'), 'directory rows in the second search', dirB());
  const itemsB = () => rows("SELECT i.name_id, i.price, i.price_at FROM supplier_items i JOIN suppliers s ON s.id=i.supplier_id WHERE s.search_id='s_b' ORDER BY i.name_id");
  ok(itemsB().length === 2 && itemsB().find((i) => i.name_id === 'mangga')?.price === 15000, 'the supplier and its price list came along', itemsB());
  ok(rows(`SELECT adds FROM contact_links WHERE id='${link.id}'`)[0].adds === 4, 'the link counts what was added');

  // a newer list: the price changes and its history is kept; renamed contacts are still the same (by number)
  exec(`UPDATE supplier_items SET price=17000, price_at='2026-11-30' WHERE id='si_1'; UPDATE house_contacts SET name='Made cleaning' WHERE id='hc_clean'`);
  im = await agent('POST', '/api/searches/s_b/contact-links/import', 'tok-cat', { url: `${BASE}/c/${link.token}.json`, prices: true });
  ok(im.status === 200 && im.j?.added === 0 && im.j.updated === 1 && im.j.entries.find((e) => e.status === 'updated'), 'second import: nothing new, the prices updated', im.j);
  ok(itemsB().find((i) => i.name_id === 'mangga')?.price === 17000 && dirB().length === 4, 'the newer price, no duplicates', [itemsB(), dirB().length]);
  const hist = rows("SELECT h.old_price, h.new_price FROM supplier_prices h JOIN supplier_items i ON i.id=h.item_id JOIN suppliers s ON s.id=i.supplier_id WHERE s.search_id='s_b'");
  ok(hist.length === 1 && hist[0].old_price === 15000 && hist[0].new_price === 17000, 'price history old → new', hist);
  // an older list never overwrites
  exec(`UPDATE supplier_items SET price=9000, price_at='2026-11-01' WHERE id='si_1'`);
  im = await post('/app/api/clink-import', { search_id: 's_b', url: `${BASE}/c/${link.token}`, prices: true }, C);
  ok(im.j?.updated === 0 && itemsB().find((i) => i.name_id === 'mangga')?.price === 17000, 'an older price is ignored', [im.j, itemsB()]);

  // ---- person in the directory API
  ok((await agent('PUT', '/api/searches/s_a/directory/dr_nanny', 'tok-ann', { person: 2 })).status === 400, 'person must be 0, 1 or null');
  const pu = await agent('PUT', '/api/searches/s_a/directory/dr_nanny', 'tok-ann', { person: 0 });
  ok(pu.status === 200 && pu.j?.entry?.person === 0, 'PUT directory sets person', pu.j);
  ok((await agent('GET', '/api/searches/s_a/directory', 'tok-ann')).j?.entries?.find((e) => e.id === 'dr_nanny')?.person === 0, 'GET directory returns person');

  // ---- revoke
  ok((await post('/app/api/clink-revoke', { id: link.id }, C)).status === 404, 'a stranger cannot revoke');
  ok((await post('/app/api/clink-revoke', { id: link.id }, A)).status === 200, 'the owner revokes');
  r = await fetch(`${BASE}/c/${link.token}.json`);
  const rj = await r.json();
  ok(r.status === 410 && rj.error === 'revoked' && rj.from?.name === 'Олег', 'JSON: 410 revoked with who', rj);
  pg = await page(`/c/${link.token}`);
  ok(pg.status === 410 && pg.text.includes('Эту ссылку убрали') && pg.text.includes('Попросите у Олега новую'), 'the 410 page', pg.text.slice(0, 200));
  im = await post('/app/api/clink-import', { search_id: 's_b', url: `${BASE}/c/${link.token}` }, C);
  ok(im.status === 410 && im.j?.error === 'revoked', 'import of a revoked link: 410', im);
  ok(dirB().length === 4, 'what was added stays');
} catch (e) { fail++; console.log('ERROR', e.stack?.slice(0, 600), srv.log().slice(-1500)); } finally { await srv.cleanup(); await TG.stop(); }
console.log(`contact links: ${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
