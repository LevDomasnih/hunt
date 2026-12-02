// Contact links (design/mockup-v9): share contacts of the directory with an open link and add a friend's link.
// 01 what to share (the directory in pick mode), 03 a private person, 02 what friends will see, 04 the link is ready, 09 my links,
// 08 add a friend's contacts. Server: /app/api/clink-* (core/API.md, "Contact links"); the public page /c/<token> is the server's.
import type { Clink, ClinkItem, ClinkPayloadItem, ClinkPick, ClinkPreview, DirEntry } from '../../types/api.js';
import { Radio, St, Toy } from '../../access.js';
import { demoOn } from '../../demo.js';
import { api, refresh } from '../core/api.js';
import { D, canVoteRole, districtShort, memberById } from '../core/data.js';
import { channelName, firstName, fmtDM, fmtDayMonth } from '../core/format.js';
import { L, LANG, pl } from '../core/i18n.js';
import { back, go, sp } from '../core/routing.js';
import { closeSheet, emit, hap, openSheet, toast, useStore } from '../core/store.js';
import { Good, OR, ordSupOfDir, useOrders } from '../orders/orders.js';
import { Av, ICONS, Icon } from '../ui/icons.js';
import { BackRound, BigWord, Sticker, Typed } from '../ui/pieces.js';
import { copyText, dealListing, inPlace, shareTg, skel } from './helpers.js';
import { DG_BUILTIN, DG_ICON, dgName, dirEntries } from './people.js';
import { html } from 'htm/preact';
import { useEffect, useState } from 'preact/hooks';

Object.assign(ICONS, {
  chain: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  hand: '<path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2"/><path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2"/><path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>',
  'link-2-off': '<path d="M9 17H7A5 5 0 0 1 7 7"/><path d="M15 7h2a5 5 0 0 1 4 8"/><line x1="8" x2="12" y1="12" y2="12"/><line x1="2" x2="22" y1="2" y2="22"/>',
  'spray-can': '<path d="M3 3h.01"/><path d="M7 5h.01"/><path d="M11 7h.01"/><path d="M3 7h.01"/><path d="M7 9h.01"/><path d="M3 11h.01"/><rect width="4" height="4" x="15" y="5"/><path d="m19 9 2 2v10c0 .6-.4 1-1 1h-6c-.6 0-1-.4-1-1V11l2-2"/><path d="m13 14 8-2"/><path d="m13 19 8-2"/>',
  'hand-heart': '<path d="M11 14h2a2 2 0 1 0 0-4h-3c-.6 0-1.1.2-1.4.6L3 16"/><path d="m7 20 1.6-1.4c.3-.4.8-.6 1.4-.6h4c1.1 0 2.1-.4 2.8-1.2l4.6-4.4a2 2 0 0 0-2.75-2.91l-4.2 3.9"/><path d="m2 15 6 6"/><path d="M19.5 8.5c.7-.7 1.5-1.6 1.5-2.7A2.73 2.73 0 0 0 16 4a2.78 2.78 0 0 0-5 1.8c0 1.2.8 2 1.5 2.8L16 12Z"/>',
});

/** The routes of this module (app.ts DETAIL, shell.ts toneFor: the sky of Ещё). */
export const CL_SCREENS = new Set(['share', 'share-person', 'share-what', 'share-ready', 'clinks', 'clink-add']);
type Choice = 'ask' | 'yes' | 'none';
type Entry = DirEntry & { house?: boolean };
const n3 = (n: number, ru: [string, string, string], en: [string, string]) => `${n} ${LANG === 'ru' ? pl(n, ...ru) : pl(n, ...en)}`;
const contactsN = (n: number) => n3(n, ['контакт', 'контакта', 'контактов'], ['contact', 'contacts']);
const posN = (n: number) => n3(n, ['позиция', 'позиции', 'позиций'], ['item', 'items']);
const oops = (e?: { code?: string }) => toast(demoOn ? L('Это демо: тут ничего не отправляется', 'This is a demo: nothing is sent') : e?.code === 'rate_limited' ? L('Слишком часто, подожди', 'Too often, wait a bit') : L('Не вышло, попробуйте ещё раз', 'That did not work, try again'));
const canShare = () => canVoteRole(D()?.me?.role) && !D()?.path?.closed;

// ---------------------------------------------------------------- entries: who is a private person, what goes with them
const entries = (): Entry[] => dirEntries();
const entryById = (id: string) => entries().find((e) => e.id === id) ?? null;
/** House contacts are people; a directory entry by `person` (1 / 0), else a supplier or food / bikes is a business. */
export function isPerson(e: Entry) {
  if (e.house) return true;
  if (e.person === 1) return true;
  if (e.person === 0) return false;
  if (ordSupOfDir(e.id)) return false;
  return e.grp !== 'food' && e.grp !== 'bikes';
}
const supToy = (kind: string | null | undefined) => (kind === 'fish' ? 'salmon' : kind === 'fruit' ? 'mango-arum' : 'sack');
const priceN = (supId: string): number | null => (OR.items?.[supId] ? OR.items[supId].length : null);
const hcRole = (e: Entry) => (e.house ? (D().house_contacts ?? []).find((c) => 'hc:' + c.id === e.id)?.role ?? null : null);
const entryIcon = (e: Entry) => (e.house && hcRole(e) === 'cleaning' ? 'spray-can' : e.icon && ICONS[e.icon] ? e.icon : (DG_ICON as { [grp: string]: string })[e.grp] ?? 'store');
/** The toy of a supplier, else its icon in a soft circle. */
function Lead({ e, size = 46 }: { e: Entry; size?: number }) {
  const s = ordSupOfDir(e.id);
  return s ? html`<span class="cl-lead"><${Good} slug=${supToy(s.kind)} size=${size} shadow=${false} /></span>` : html`<span class="cl-ico"><${Icon} n=${entryIcon(e)} /></span>`;
}
const refOf = (e: Entry) => (e.house ? { kind: 'house' as const, ref_id: String(e.id).slice(3) } : { kind: 'dir' as const, ref_id: String(e.id) });
const shortSub = (s: string | null | undefined) => String(s ?? '').split(/\s+·\s+|,\s*/)[0].trim();

// ---------------------------------------------------------------- the flow (01 → 03 per person → 02 → 04): kept while the app is open
// seen: the persons whose choice was confirmed on the desk (its ticket opens when a person is ticked)
const F = { sid: '', picked: [] as string[], choice: {} as { [id: string]: Choice }, prices: {} as { [id: string]: boolean }, title: null as string | null, note: '', sign: true, seed: '', fromWhat: false, seen: [] as string[] };
function flow() {
  const sid = D().search.id;
  if (F.sid !== sid) Object.assign(F, { sid, picked: [], choice: {}, prices: {}, title: null, note: '', sign: true, seed: '', fromWhat: false, seen: [] });
  return F;
}
const resetFlow = () => { F.sid = ''; };
/** The demo opens any step straight away (screenshots): it picks the food of the demo home. */
function demoFill() {
  const f = flow();
  if (!demoOn || f.picked.length) return f;
  const all = entries();
  const food = all.filter((e) => e.grp === 'food');
  f.picked = (food.length ? food : all).slice(0, 2).map((e) => String(e.id));
  return f;
}
/** "Поделиться" on an entry starts the list with it (once); the demo picks its food. */
export function seedFlow(arg?: string) {
  const f = arg ? flow() : demoFill();
  if (arg && f.seed !== arg) { f.seed = arg; f.picked = entryById(arg) ? [arg] : []; }
  return f;
}
const pickedEntries = () => flow().picked.map(entryById).filter(Boolean);
const personsPicked = () => pickedEntries().filter(isPerson);
/** Where "Дальше" goes: the next private person, then "what friends will see". */
function nextStep(after: string | null) {
  const ps = personsPicked();
  const i = after ? ps.findIndex((e) => e.id === after) + 1 : 0;
  return ps[i] ? sp('share-person', ps[i].id) : sp('share-what');
}
function defTitle(list: Entry[]) {
  const area = districtShort(dealListing());
  if (list.length === 1) return [list[0].name, shortSub(list[0].subtitle)].filter(Boolean).join(', ').slice(0, 60);
  if (list.every((e) => e.grp === 'food')) return [L('Наша еда', 'Our food'), area ? inPlace(area) : ''].filter(Boolean).join(' ');
  return area ? `${L('Наши контакты', 'Our contacts')} ${inPlace(area)}` : `${contactsN(list.length)} ${L('из Hunt', 'from Hunt')}`;
}

// ---------------------------------------------------------------- pieces
const Scr = ({ children, cls = '' }: { children?: unknown; cls?: string }) => html`<main class=${'screen no-nav or-scr ax cl ' + cls}>${children}</main>`;
const Head = ({ title }: { title: string }) => html`<div class="cl-head"><${BackRound} /><${Typed} lines=${[title]} as="h1" /></div>`;
const Dock = ({ children }: { children?: unknown }) => html`<div class="or-send or-dock">${children}</div>`;
const Cap = ({ title, n, ic }: { title: string; n?: number | null; ic?: string }) => html`<p class="cl-cap">${ic && html`<${Icon} n=${ic} cls="sm" />`}<b>${title}</b>${n != null && html`<span>${n}</span>`}</p>`;
const Word = ({ text }: { text: string }) => html`<div class="cl-word" aria-hidden="true"><${BigWord} text=${text} cls="or-word" /></div>`;
const Switch = ({ on, label, onChange }: { on: boolean; label: string; onChange: (v: boolean) => void }) => html`<button class="cl-sw" role="switch" aria-checked=${on ? 'true' : 'false'} aria-label=${label} onClick=${(ev: Event) => { ev.stopPropagation(); hap.sel(); onChange(!on); }}><span class=${'sw' + (on ? ' on' : '')}><i></i></span></button>`;
const Wait = ({ err = false }: { err?: boolean }) => html`<${Scr}><${BackRound} />${err ? html`<p class="w8-sub">${L('Не загрузилось. Проверьте интернет', 'Did not load. Check the connection')}</p>` : skel(360)}<//>`;
const Hand = ({ children }: { children?: unknown }) => html`<span class="ax-st wait"><${Icon} n="hand" cls="sm" />${children}</span>`;
/** The white paper out of the black slot (the receipt of orders and access). */
const Paper = ({ children, corner = null }: { children?: unknown; corner?: unknown }) => html`<div class="rcpt print ax-paper cl-paper with-slot"><div class="rcpt-slot" aria-hidden="true"><i></i></div><div class="rcpt-clip"><div class="rcpt-paper"><span class="rcpt-bg" aria-hidden="true"><i></i></span><div class="rcpt-in">${children}</div></div></div>${corner}</div>`;
const RLine = ({ title, sub, st }: { title: string; sub?: string | null; st: unknown }) => html`<div class="ax-rl"><span class="grow"><b>${title}</b>${sub && html`<i>${sub}</i>`}</span>${st}</div>`;
const NotYours = () => html`<${Scr}><${Head} title=${L('Поделиться', 'Share')} /><p class="w8-sub">${L('Делиться контактами могут участники поиска', 'Members of the search can share contacts')}</p><//>`;

// ---------------------------------------------------------------- 01 · what to share
/** The directory in the order of the share list: food, bikes, services, health, own groups, the home. */
export function pickGroups() {
  const d = D();
  const all = entries();
  const custom = (d.search.dir_groups ?? []).map((g: { key: string }) => g.key);
  const order = ['food', 'bikes', 'services', 'health', ...custom, 'home'].filter((k, i, a) => a.indexOf(k) === i && (DG_BUILTIN.includes(k) || custom.includes(k)));
  return order.map((k) => ({ k, items: all.filter((e) => e.grp === k) })).filter((g) => g.items.length);
}
/** The rows with checkboxes (phone 01; the desk passes desk: one sub line + the "частный человек" tag, sel = the person in the ticket). */
export function PickList({ groups, picked, onToggle, desk = false, sel = null }: { groups: { k: string; items: Entry[] }[]; picked: string[]; onToggle: (id: string) => void; desk?: boolean; sel?: string | null }) {
  return html`${groups.map((g) => html`<div key=${g.k} class="cl-grp"><${Cap} title=${dgName(g.k)} n=${g.items.length} />
      ${g.items.map((e) => {
        const on = picked.includes(String(e.id));
        const s = ordSupOfDir(e.id);
        const pn = s ? priceN(s.id) : null;
        const person = isPerson(e);
        if (desk) {
          const sub = [e.subtitle, pn ? `${L('прайс', 'price list')} ${posN(pn)}` : null].filter(Boolean).join(' · ');
          return html`<button key=${e.id} class=${'cl-row' + (sel === String(e.id) ? ' sel' : '')} role="checkbox" aria-checked=${on ? 'true' : 'false'} onClick=${() => onToggle(String(e.id))}><${Lead} e=${e} />
            <span class="grow"><b>${e.name}</b><span class="cl-subt">${sub && html`<i>${sub}</i>`}${person && html`<em class="cl-tag">${L('частный человек', 'a private person')}</em>`}</span></span>
            <span class="cl-check">${on && html`<${Icon} n="check" cls="sm" />`}</span></button>`;
        }
        const sub = [e.subtitle, person ? L('частный человек', 'a private person') : null].filter(Boolean).join(' · ');
        return html`<button key=${e.id} class="cl-row" role="checkbox" aria-checked=${on ? 'true' : 'false'} onClick=${() => onToggle(String(e.id))}><${Lead} e=${e} />
          <span class="grow"><b>${e.name}</b>${sub && html`<i>${sub}</i>`}${pn ? html`<i>${L('прайс', 'price list')} ${posN(pn)}</i>` : null}</span>
          <span class="cl-check">${on && html`<${Icon} n="check" cls="sm" />`}</span></button>`;
      })}</div>`)}`;
}
export function SharePick({ arg }: { arg?: string }) {
  useStore();
  useOrders(true);
  const [, re] = useState(0);
  if (!canShare()) return html`<${NotYours} />`;
  const f = seedFlow(arg);
  const all = entries();
  const groups = pickGroups();
  const n = f.picked.filter((id) => all.some((e) => e.id === id)).length;
  const toggle = (id: string) => { hap.sel(); f.picked = f.picked.includes(id) ? f.picked.filter((x) => x !== id) : [...f.picked, id]; re((x) => x + 1); };
  return html`<${Scr}>
    <${Head} title=${L('Чем поделиться', 'What to share')} />
    <p class="w8-sub">${L('Друзья откроют ссылку, увидят карточки и добавят их к себе в Hunt', 'Friends open the link, see the cards and add them to their Hunt')}</p>
    ${groups.length ? html`<${PickList} groups=${groups} picked=${f.picked} onToggle=${toggle} />`
      : html`<p class="w8-sub">${L('В Контактах пока пусто: делиться нечем', 'Contacts are empty: nothing to share yet')}</p>`}
    <${Word} text=${L('Свои', 'Ours')} />
    <${Dock}><button class="btn accent big grow" disabled=${!n} onClick=${() => { f.fromWhat = false; go(nextStep(null)); }}><${Icon} n="chain" cls="sm" />${n ? L(`Ссылка на ${contactsN(n)}`, `A link to ${contactsN(n)}`) : L('Выберите контакты', 'Pick contacts')}</button><//>
  <//>`;
}

// ---------------------------------------------------------------- 03 · a private person
export function SharePerson({ arg }: { arg?: string }) {
  useStore();
  const [, re] = useState(0);
  if (!canShare()) return html`<${NotYours} />`;
  const f = demoFill();
  const e = (arg ? entryById(arg) : null) ?? (demoOn && !arg ? entries().find(isPerson) ?? null : null);
  useEffect(() => { if (!e) go(sp('share'), true); }, [!!e]);
  if (!e) return null;
  const id = String(e.id);
  const c: Choice = f.choice[id] ?? 'ask';
  const set = (k: Choice) => { hap.sel(); f.choice[id] = k; re((x) => x + 1); };
  const name = firstName(e.name);
  const ch = e.channel && e.channel !== 'map' ? channelName(e.channel) : null;
  const what = shortSub(e.subtitle);
  const next = () => {
    f.choice[id] = c;
    if (f.fromWhat) { f.fromWhat = false; back(); } else go(nextStep(id));
  };
  return html`<${Scr}><${BackRound} />
    <section class="w8-hero ax-hero cl-hero" style="height:220px"><${BigWord} text=${L('Лично', 'Private')} cls="or-word ax-word" />
      <${Toy} n=${hcRole(e) === 'cleaning' ? 'broom' : 'phone'} s=${170} x="50%" y=${20} r=${-8} />
      <${Sticker} text=${L('Личный номер', 'A private number')} cls="br ax-sticker cl-sticker" /><//>
    <${Typed} lines=${[L(`${e.name} — частный человек`, `${e.name} is a private person`)]} as="h1" />
    <p class="w8-sub">${L('Номер увидит любой, у кого окажется ссылка. Ссылку могут переслать дальше ваших друзей', 'Anyone with the link sees the number. The link can travel beyond your friends')}</p>
    <div class="ax-list" role="radiogroup" aria-label=${e.name}>
      <${Radio} on=${c === 'ask'} onClick=${() => set('ask')} title=${L(`Сначала спросить ${name}`, `Ask ${name} first`)} tag=${L('лучше', 'better')}
        sub=${L(`Hunt напишет${ch ? ` в ${ch}` : ''}, можно ли дать номер друзьям. В ссылке появится после «да»`, `Hunt asks${ch ? ` on ${ch}` : ''} whether friends may get the number. It shows up after a yes`)} />
      <${Radio} on=${c === 'yes'} onClick=${() => set('yes')} title=${L('Уже договорились', 'Already agreed')} sub=${L('Номер уйдёт сразу', 'The number goes at once')} />
      <${Radio} on=${c === 'none'} onClick=${() => set('none')} title=${L('Без номера', 'Without the number')}
        sub=${L(`Друзья увидят имя${what ? `, «${what}»` : ''} и ваш отзыв. Номер спросят у вас`, `Friends see the name${what ? `, “${what}”` : ''} and your note. They ask you for the number`)} />
    </div>
    <${Dock}><button class="btn accent big grow" onClick=${next}>${L('Дальше', 'Next')}</button><button class="btn surface big" onClick=${back}>${L('Отмена', 'Cancel')}</button><//>
  <//>`;
}

// ---------------------------------------------------------------- 02 · what friends will see
/** "В ссылке": what goes with each picked entry; a supplier has the price switch, a person opens their choice again. */
export function WhatItems({ list, onPrices, onPerson }: { list: Entry[]; onPrices: () => void; onPerson: (id: string) => void }) {
  const f = flow();
  return html`${list.map((e) => {
    const id = String(e.id), s = ordSupOfDir(e.id), p = isPerson(e);
    const on = f.prices[id] !== false;
    if (s) return html`<div key=${id} class="cl-row cl-static"><${Lead} e=${e} /><span class="grow"><b>${e.name}</b><i>${on ? L('номер, доставка, прайс', 'number, delivery, price list') : L('номер и доставка', 'number and delivery')}</i></span>
      <${Switch} on=${on} label=${L('Прайс', 'Price list') + ': ' + e.name} onChange=${(v: boolean) => { f.prices[id] = v; onPrices(); }} /></div>`;
    if (p) return html`<button key=${id} class="cl-row" onClick=${() => onPerson(id)}><${Lead} e=${e} /><span class="grow"><b>${e.name}</b><i>${[L('частный человек', 'a private person'), choiceSub(f.choice[id] ?? 'ask')].join(', ')}</i></span><${Icon} n="chev" cls="sm" /></button>`;
    return html`<div key=${id} class="cl-row cl-static"><${Lead} e=${e} /><span class="grow"><b>${e.name}</b><i>${e.map_url || e.lat != null ? L('номер и место на карте', 'number and the map pin') : L('номер и адрес', 'number and address')}</i></span></div>`;
  })}`;
}
/** The signature switch: the name and the toy, or "Друг делится". */
export function SignRow({ onChange }: { onChange: () => void }) {
  const f = flow();
  const me = memberById(D().user.id);
  const myName = firstName(D().user.display_name || me?.name);
  return html`<div class="cl-row cl-static">${me ? html`<span class="cl-lead"><${Av} m=${me} size=${46} /></span>` : null}<span class="grow"><b>${f.sign ? L(`Подпись «${myName}»`, `Signed “${myName}”`) : L('Без подписи', 'Unsigned')}</b><i>${f.sign ? L('имя и игрушка, больше ничего', 'the name and the toy, nothing else') : L('друзья увидят «Друг делится»', 'friends see “A friend shares”')}</i></span>
      <${Switch} on=${f.sign} label=${L('Подпись', 'Signature')} onChange=${(v: boolean) => { f.sign = v; onChange(); }} /></div>`;
}
/** Creates the link from the flow (the choices per person, the price switches, the signature); the flow starts over. */
export async function createLink(list: Entry[], title: string, note: string): Promise<Clink> {
  const f = flow();
  const items: ClinkPick[] = list.map((e) => {
    const p = isPerson(e), c: Choice = f.choice[String(e.id)] ?? 'ask', s = ordSupOfDir(e.id);
    return { ...refOf(e), prices: !!s && f.prices[String(e.id)] !== false, phone: !(p && c === 'none'), consent: p ? (c === 'ask' ? 'ask' : c === 'yes' ? 'yes' : null) : null };
  });
  const r = await api<{ ok: boolean; link: Clink }>('/app/api/clink-create', { search_id: D().search.id, title: title.trim().slice(0, 80), note: note.trim().slice(0, 240) || null, sign: f.sign, items });
  if (CL.sid === D().search.id && CL.v) CL.v = [r.link, ...CL.v.filter((x) => x.id !== r.link.id)];
  hap.ok();
  resetFlow();
  return r.link;
}
const choiceSub = (c: Choice) => (c === 'ask' ? L('номер после «да»', 'the number after a yes') : c === 'yes' ? L('номер, уже договорились', 'the number, agreed') : L('без номера', 'no number'));
export function ShareWhat() {
  useStore();
  useOrders(true);
  const f = demoFill();
  const list = pickedEntries();
  const [title, setTitle] = useState(() => f.title ?? defTitle(list));
  const [note, setNote] = useState(f.note);
  const [edit, setEdit] = useState<'' | 'title' | 'note'>('');
  const [busy, setBusy] = useState(false);
  const [, re] = useState(0);
  useEffect(() => { if (!list.length) go(sp('share'), true); }, [list.length]);
  if (!canShare()) return html`<${NotYours} />`;
  if (!list.length) return null;
  const keep = () => { f.title = title; f.note = note; };
  const create = async () => {
    if (!title.trim()) { setEdit('title'); return; }
    keep();
    setBusy(true);
    try {
      const link = await createLink(list, title, note);
      go(sp('share-ready', link.id), true);
    } catch (e) { oops(e); }
    setBusy(false);
  };
  const editRow = (k: 'title' | 'note') => html`<button class="cl-pen" aria-label=${k === 'title' ? L('Изменить название', 'Edit the name') : L('Изменить пару слов', 'Edit the note')} onClick=${() => { hap.sel(); setEdit(edit === k ? '' : k); }}><${Icon} n=${edit === k ? 'check' : 'pencil'} /></button>`;
  return html`<${Scr}>
    <${Head} title=${L('Что увидят друзья', 'What friends will see')} />
    <div class="cl-row cl-static">
      <span class="grow">${edit === 'title' ? html`<input class="e-input cl-in" aria-label=${L('Название ссылки', 'The link name')} value=${title} maxLength=${80} autoFocus onInput=${(ev: Event) => setTitle((ev.currentTarget as HTMLInputElement).value)} onBlur=${() => { keep(); setEdit(''); }} onKeyDown=${(ev: KeyboardEvent) => ev.key === 'Enter' && setEdit('')} />`
        : html`<b>${title || L('Без названия', 'No name')}</b>`}<i>${L('название ссылки', 'the link name')}</i></span>${editRow('title')}</div>
    <${Cap} title=${L('В ссылке', 'In the link')} n=${list.length} />
    <${WhatItems} list=${list} onPrices=${() => re((x) => x + 1)} onPerson=${(id: string) => { keep(); f.fromWhat = true; go(sp('share-person', id)); }} />
    <${Cap} title=${L('От вас', 'From you')} />
    <div class="cl-row cl-static">
      <span class="grow">${edit === 'note' ? html`<textarea class="e-input cl-in" rows="3" maxLength=${240} aria-label=${L('Пара слов', 'A few words')} placeholder=${L('Берём тут фрукты каждую неделю', 'We buy fruit here every week')} value=${note} autoFocus onInput=${(ev: Event) => setNote((ev.currentTarget as HTMLTextAreaElement).value)} onBlur=${() => { keep(); setEdit(''); }}></textarea>`
        : html`<b class="cl-quote">${note.trim() ? `«${note.trim()}»` : L('Пара слов от вас', 'A few words from you')}</b>`}<i>${L('пара слов, видна всем', 'a few words, everyone sees them')}</i></span>${editRow('note')}</div>
    <${SignRow} onChange=${() => re((x) => x + 1)} />
    <${Cap} title=${L('Не уйдёт', 'Stays with you')} ic="lock" />
    <p class="cl-p">${L('Дом, заказы, траты, переписка и ваш телефон', 'The home, orders, spending, chats and your phone')}</p>
    <${Dock}><button class="btn accent big grow" disabled=${busy} onClick=${create}>${L('Создать ссылку', 'Create the link')}</button><//>
  <//>`;
}

// ---------------------------------------------------------------- the links of this search
const CL = { sid: '', v: null as Clink[] | null, err: false, at: 0 };
async function loadClinks(sid: string) {
  try {
    const r = await api<{ links: Clink[] }>('/app/api/clinks?search_id=' + encodeURIComponent(sid));
    CL.sid = sid; CL.v = r.links ?? []; CL.err = false; CL.at = Date.now();
  } catch { if (CL.sid !== sid) { CL.sid = sid; CL.v = null; } CL.err = true; }
  emit();
}
function useClinks() {
  useStore();
  const sid = D().search.id;
  useEffect(() => { if (CL.sid !== sid || !CL.v || Date.now() - CL.at > 15e3) loadClinks(sid); }, [sid]);
  return CL.sid === sid ? CL : { v: null as Clink[] | null, err: false };
}
const itName = (it: ClinkItem) => it.name ?? L('Удалённый контакт', 'A deleted contact');
const itemEntry = (it: ClinkItem) => entryById(it.kind === 'house' ? 'hc:' + it.ref_id : it.ref_id);
const prettyUrl = (u: string) => String(u ?? '').replace(/^https?:\/\//, '');
/** What goes with one item, in words (the receipt of 04). */
function itemSub(it: ClinkItem) {
  const e = itemEntry(it);
  const s = it.kind === 'dir' ? ordSupOfDir(it.ref_id) : null;
  if (s) { const pn = priceN(s.id); return it.prices ? `${L('номер, доставка, прайс', 'number, delivery, price list')}${pn ? ' ' + posN(pn) : ''}` : L('номер и доставка', 'number and delivery'); }
  if (!it.phone) return [L('без номера', 'no number'), shortSub(e?.subtitle) || null].filter(Boolean).join(', ');
  if (it.consent === 'asked') return L(`появится после «да» ${firstName(itName(it))}`, `shows up after ${firstName(itName(it))} says yes`);
  if (it.person) return [L('номер', 'number'), shortSub(e?.subtitle) || null].filter(Boolean).join(', ');
  return e?.map_url || e?.lat != null ? L('номер и место на карте', 'number and the map pin') : L('номер и адрес', 'number and address');
}
const itemSt = (it: ClinkItem) => (it.consent === 'asked' ? html`<${Hand}>${L('ждём «да»', 'waiting')}<//>` : it.consent === 'no' ? html`<${St} k="off">${L('не в ссылке', 'not shared')}<//>` : html`<${St} k="done">${L('в ссылке', 'in the link')}<//>`);

// ---------------------------------------------------------------- 04 · the link is ready
/** "Отправить": the Telegram chat picker with the link. */
export function sendLink(link: Clink) { hap.sel(); shareTg(link.url, L(`${link.title}: контакты в Hunt`, `${link.title}: contacts in Hunt`)); }
/** The printed link: the title, the address, one line per item with its state, what stays, and since when it works. */
export function ReadyLines({ link }: { link: Clink }) {
  const on = link.status === 'active';
  return html`<p class="cl-rt">${link.title}</p>
      <span class="cl-mono">${prettyUrl(link.url)}</span>
      ${link.items.map((it) => html`<${RLine} key=${it.id} title=${itName(it)} sub=${it.name == null ? L('удалили из Контактов, в ссылке его нет', 'removed from Contacts, not in the link') : itemSub(it)} st=${it.name == null ? html`<${St} k="off">${L('нет', 'gone')}<//>` : on ? itemSt(it) : html`<${St} k="off">${L('закрыто', 'closed')}<//>`} />`)}
      ${(link.note || link.sign) && html`<${RLine} title=${link.note && link.sign ? L('Пара слов и подпись', 'A few words and the signature') : link.note ? L('Пара слов', 'A few words') : L('Подпись', 'The signature')}
        sub=${link.note ? `«${link.note.length > 26 ? link.note.slice(0, 24).trim() + '…' : link.note}»` : L('имя и игрушка', 'the name and the toy')} st=${html`<${St} k="done">${L('в ссылке', 'in the link')}<//>`} />`}
      <${RLine} title=${L('Дом, заказы, траты', 'Home, orders, spending')} sub=${L('и ваш телефон', 'and your phone')} st=${html`<${St} k="lock">${L('не уйдут', 'stay')}<//>`} />
      <p class="cl-rf">${on ? L('Работает, пока не отзовёте', 'Works until you revoke it') : L(`Отозвали ${fmtDM(link.revoked_at ?? link.created_at)}`, `Revoked on ${fmtDM(link.revoked_at ?? link.created_at)}`)}</p>`;
}
export function ShareReady({ arg }: { arg?: string }) {
  useOrders(true);
  const c = useClinks();
  const link = c.v?.find((x) => x.id === arg) ?? (demoOn && c.v ? c.v.find((x) => x.status === 'active') ?? null : null);
  if (!link) return c.v ? html`<${Scr}><${Head} title=${L('Ссылка', 'The link')} /><p class="w8-sub">${L('Такой ссылки нет', 'No such link')}</p><${Dock}><button class="btn accent big grow" onClick=${() => go(sp('clinks'), true)}>${L('Мои ссылки', 'My links')}</button><//><//>` : html`<${Wait} err=${c.err} />`;
  const on = link.status === 'active';
  return html`<${Scr}>
    <${Head} title=${on ? L('Ссылка готова', 'The link is ready') : L('Ссылку отозвали', 'The link is revoked')} />
    <${Paper}><${ReadyLines} link=${link} /><//>
    ${on ? html`<p class="ax-path">${L('«Отправить» откроет выбор чата в Telegram. Ссылку можно отозвать в «Контакты → Мои ссылки»', '“Send” opens the Telegram chat picker. You can revoke the link in “Contacts → My links”')}</p>
      ${arg && html`<div><button class="btn sm surface thin cl-pill" onClick=${() => openSheet('clink_revoke', link.id)}>${L('Отозвать', 'Revoke')}</button></div>`}
      <${Dock}><button class="btn accent big grow" onClick=${() => sendLink(link)}><${Icon} n="send" cls="sm" />${L('Отправить', 'Send')}</button><button class="btn surface big" onClick=${() => copyText(link.url)}>${L('Скопировать', 'Copy')}</button><//>`
      : html`<p class="ax-path">${L('Ссылка больше не открывается. То, что друзья уже добавили, осталось у них', 'The link no longer opens. What friends already added stays with them')}</p>`}
  <//>`;
}

// ---------------------------------------------------------------- 09 · my links
/** Active first, then by date. */
export const sortLinks = (v: Clink[]) => [...v].sort((a, b) => (a.status === b.status ? String(b.created_at).localeCompare(String(a.created_at)) : a.status === 'active' ? -1 : 1));
/** One link in "Мои ссылки": who waits, how often it was opened, "Отозвать"; a revoked one is a calm static row. sel = open on the desk. */
export function LinkRow({ k, open, sel = false }: { k: Clink; open: () => void; sel?: boolean }) {
  const on = k.status === 'active';
  const asked = on ? k.items.filter((it) => it.consent === 'asked') : [];
  const one = k.items.length === 1 ? itemEntry(k.items[0]) : null;
  const lead = !on ? html`<span class="cl-ico off"><${Icon} n="link-2-off" /></span>` : one ? html`<${Lead} e=${one} />` : html`<span class="cl-ico ink"><${Icon} n="chain" /></span>`;
  const sub = !on ? L(`отозвали ${fmtDM(k.revoked_at ?? k.created_at)}`, `revoked on ${fmtDM(k.revoked_at ?? k.created_at)}`)
    : asked.length && asked.length === k.items.length ? L(`ждём «да» ${asked.map((it) => firstName(itName(it))).join(', ')}`, `waiting for ${asked.map((it) => firstName(itName(it))).join(', ')} to say yes`) : contactsN(k.items.length);
  const sub2 = on && !(asked.length && asked.length === k.items.length) ? (k.opens ? L(`открыли ${k.opens} ${pl(k.opens, 'раз', 'раза', 'раз')}, добавили ${k.adds}`, `opened ${k.opens} ${pl(k.opens, 'time', 'times')}, added ${k.adds}`) : L('ещё не открывали', 'not opened yet')) : null;
  const right = !on ? null : asked.length ? html`<${Hand}>${L('ждём', 'waiting')}<//>` : html`<button class="btn sm surface thin cl-pill" aria-label=${L('Отозвать', 'Revoke') + ': ' + k.title} onClick=${(ev: Event) => { ev.stopPropagation(); openSheet('clink_revoke', k.id); }}>${L('Отозвать', 'Revoke')}</button>`;
  const inner = html`${lead}<span class="grow"><b>${k.title}</b><i>${sub}</i>${sub2 && html`<i>${sub2}</i>`}</span>${right}`;
  return on ? html`<div class=${'cl-row' + (sel ? ' sel' : '')} role="button" tabindex="0" aria-current=${sel ? 'true' : null} onClick=${open} onKeyDown=${(ev: KeyboardEvent) => ev.key === 'Enter' && open()}>${inner}</div>`
    : html`<div class=${'cl-row cl-static off' + (sel ? ' sel' : '')}>${inner}</div>`;
}
export function Clinks() {
  useOrders();
  const c = useClinks();
  if (!c.v) return html`<${Wait} err=${c.err} />`;
  const list = sortLinks(c.v);
  return html`<${Scr}>
    <${Head} title=${L('Мои ссылки', 'My links')} />
    ${list.length ? html`<div class="cl-list">${list.map((k) => html`<${LinkRow} key=${k.id} k=${k} open=${() => go(sp('share-ready', k.id))} />`)}</div>
      <p class="ax-path cl-foot">${L('Отозванная ссылка сразу перестаёт открываться. То, что друзья уже добавили, остаётся у них', 'A revoked link stops opening at once. What friends already added stays with them')}</p>`
      : html`<p class="w8-sub">${L('Ссылок пока нет. Поделитесь рынком, байками или уборкой: друзья добавят их к себе в Hunt', 'No links yet. Share your market, bikes or cleaner: friends add them to their Hunt')}</p>`}
    <${Word} text=${L('Ссылки', 'Links')} />
    ${canShare() && html`<${Dock}><button class="btn accent big grow" onClick=${() => go(sp('share'))}><${Icon} n="share-2" cls="sm" />${L('Поделиться контактами', 'Share contacts')}</button><//>`}
  <//>`;
}
/** "Отозвать" asks first, like every destructive action. */
export function ClinkRevokeSheet({ id }: { id: string }) {
  useStore();
  const [busy, setBusy] = useState(false);
  const k = (CL.v ?? []).find((x) => x.id === id);
  if (!k) return html`<p class="muted">—</p><button class="btn ghost block" onClick=${closeSheet}>${L('Закрыть', 'Close')}</button>`;
  const run = async () => {
    setBusy(true);
    try {
      await api('/app/api/clink-revoke', { id });
      Object.assign(k, { status: 'revoked', revoked_at: new Date().toISOString() });
      hap.ok(); closeSheet(); toast(L('Ссылку отозвали', 'The link is revoked')); emit();
    } catch (e) { oops(e); }
    setBusy(false);
  };
  return html`<h2>${L('Отозвать ссылку?', 'Revoke the link?')}</h2>
    <p class="st-p">${L(`«${k.title}» сразу перестанет открываться${k.adds ? `. Добавили ${k.adds}: у них всё останется` : ''}. Вернуть её нельзя, только сделать новую`, `“${k.title}” stops opening at once${k.adds ? `. ${k.adds} added it: they keep what they have` : ''}. It cannot come back, only a new one`)}</p>
    <div class="st-col"><button class="btn accent big block" disabled=${busy} onClick=${run}><${Icon} n="link-2-off" cls="sm" />${L('Отозвать', 'Revoke')}</button>
      <button class="btn surface big block" onClick=${closeSheet}>${L('Оставить', 'Keep')}</button></div>`;
}

// ---------------------------------------------------------------- 08 · add a friend's contacts
const LINK_RE = /^(https?:\/\/[^\s/?#]+\/c\/[a-z0-9]{10,40})(?![a-z0-9])/i;
/** A pasted link as the server takes it: https, no spaces, nothing after the token (a contact page /c/<token>/<item> → the link). */
export function normLink(s: string) {
  let u = String(s ?? '').trim().split(/\s+/).find((w) => /\/c\/[a-z0-9]/i.test(w)) ?? '';
  if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u.match(LINK_RE)?.[1] ?? null;
}
/** The add screen with a link (#/s/<sid>/clink-add/<url encoded twice>), "paste" = the paste field, none = the pending deep link. */
export const clinkAddPath = (url: string, sid?: string) => (sid ? `/s/${sid}/clink-add/${encodeURIComponent(encodeURIComponent(url))}` : sp('clink-add', encodeURIComponent(url)));
const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
export type Prev = { st: 'load' } | { st: 'ok'; p: ClinkPreview } | { st: 'err'; kind: 'revoked' | 'bad' | 'none' | 'net'; name: string | null };
function errKind(e: { code?: string; status?: number; data?: { from?: { name?: string | null } } }): Prev {
  if (e?.status === 410 || e?.code === 'revoked') return { st: 'err', kind: 'revoked', name: e?.data?.from?.name ?? null };
  if (e?.code === 'no_link') return { st: 'err', kind: 'none', name: null };
  if (e?.status === 404 || e?.status === 400 || ['not_hunt', 'bad_url', 'not_found', 'bad_link', 'invalid'].includes(String(e?.code))) return { st: 'err', kind: 'bad', name: null };
  return { st: 'err', kind: 'net', name: null };
}
const PV = new Map<string, Prev>();
const PVL = new Set<string>();
/** Asks the server what is inside a friend's link; the result stays for the desk's device and the next look. */
export async function loadPreview(url: string): Promise<Prev> {
  PVL.add(url);
  let v: Prev;
  try {
    const p = await api<ClinkPreview>('/app/api/clink-preview', { search_id: D().search.id, url });
    v = p?.link ? { st: 'ok', p } : { st: 'err', kind: 'bad', name: null };
  } catch (e) { v = errKind(e as { code?: string; status?: number }); }
  PVL.delete(url);
  PV.set(url, v);
  emit();
  return v;
}
/** The preview of a link as last loaded (load = not yet); the desk refreshes it once per opening. */
export function usePreview(url: string | null): Prev | null {
  useStore();
  useEffect(() => { if (url && !PVL.has(url)) loadPreview(url); }, [url]);
  return url ? PV.get(url) ?? { st: 'load' } : null;
}
export const previewOf = (url: string | null): Prev | null => (url ? PV.get(url) ?? null : null);
/** The link of the add screen: the route's (encoded), "paste" = none yet, nothing = the pending deep link. */
export const clinkUrlOf = (arg?: string): string | null => (arg === 'paste' ? null : arg ? dec(arg) : D().pending_clink?.url ?? null);
/** Adds the friend's contacts (and their price lists when on), then opens Контакты. */
export async function importLink(url: string, prices: boolean) {
  const r = await api<{ ok: boolean; added: number; updated: number }>('/app/api/clink-import', { search_id: D().search.id, url, prices, skip: [] });
  hap.ok();
  toast([r.added ? L(`Добавили ${contactsN(r.added)}`, `Added ${contactsN(r.added)}`) : null, r.updated ? L(`обновили ${r.updated}`, `updated ${r.updated}`) : null].filter(Boolean).join(', ') || L('Всё уже было у вас', 'You already had all of it'));
  if (D().pending_clink) D().pending_clink = null;
  refresh();
  go(sp('directory'), true);
}
/** A link that cannot be shown: removed, not a Hunt link, unknown, or no connection. */
export function PrevErr({ pv, onRetry, onPaste }: { pv: Extract<Prev, { st: 'err' }>; onRetry: () => void; onPaste: () => void }) {
  const t1 = pv.kind === 'revoked' ? (pv.name ? L('Эту ссылку убрали', `${pv.name} removed this link`) : L('Эту ссылку убрали', 'This link was removed'))
    : pv.kind === 'bad' ? L('Это не ссылка Hunt', 'Not a Hunt link') : pv.kind === 'none' ? L('Такой ссылки нет', 'No such link') : L('Нет связи', 'No connection');
  const t2 = pv.kind === 'revoked' ? L('Контакты по ней больше не показываются. Попросите новую', 'Its contacts are no longer shown. Ask for a new one')
    : pv.kind === 'bad' ? L('Hunt добавляет контакты по ссылкам вида …/c/… из любого Hunt', 'Hunt adds contacts from links like …/c/… from any Hunt')
    : pv.kind === 'none' ? L('Проверьте, что скопировали её целиком, или попросите новую', 'Check that you copied all of it, or ask for a new one') : L('Не достучались до сервера этой ссылки. Проверьте интернет и попробуйте ещё раз', 'Could not reach the server of this link. Check the connection and try again');
  return html`<${Scr}><${BackRound} />
      <section class="w8-hero ax-hero cl-hero" style="height:200px"><${BigWord} text=${pv.kind === 'net' ? L('Связь', 'Signal') : L('Нет', 'No')} cls="or-word ax-word" /><${Toy} n=${pv.kind === 'net' ? 'phone' : 'lock'} s=${160} x="50%" y=${20} r=${-6} /><//>
      <${Typed} lines=${[t1]} as="h1" /><p class="w8-sub">${t2}</p>
      <${Dock}>${pv.kind === 'net' ? html`<button class="btn accent big grow" onClick=${onRetry}>${L('Ещё раз', 'Try again')}</button>`
        : pv.kind === 'bad' || pv.kind === 'none' ? html`<button class="btn accent big grow" onClick=${onPaste}>${L('Вставить другую', 'Paste another')}</button>` : null}
        <button class=${'btn big ' + (pv.kind === 'revoked' ? 'accent grow' : 'surface')} onClick=${back}>${L('Закрыть', 'Close')}</button><//>
    <//>`;
}
export function Paste({ onUrl }: { onUrl: (u: string) => void }) {
  const [v, setV] = useState('');
  const [err, setErr] = useState(false);
  const go1 = () => { const u = normLink(v); if (!u) { setErr(true); return; } hap.sel(); onUrl(u); };
  return html`<${Scr}>
    <${Head} title=${L('Ссылка от друга', 'A link from a friend')} />
    <p class="w8-sub">${L('Вставьте ссылку на контакты из любого Hunt. Сначала покажем, что в ней, добавите сами', 'Paste a contacts link from any Hunt. You see what is inside first and add it yourself')}</p>
    <input class="e-input cl-in" type="url" inputmode="url" autoFocus aria-label=${L('Ссылка', 'The link')} placeholder="https://…/c/…" value=${v} onInput=${(ev: Event) => { setV((ev.currentTarget as HTMLInputElement).value); setErr(false); }} onKeyDown=${(ev: KeyboardEvent) => ev.key === 'Enter' && go1()} />
    ${err && html`<p class="cl-err" role="alert">${L('Это не ссылка Hunt: в ней должно быть …/c/…', 'Not a Hunt link: it has …/c/… in it')}</p>`}
    <${Dock}><button class="btn accent big grow" disabled=${!v.trim()} onClick=${go1}>${L('Посмотреть', 'Look inside')}</button><//>
  <//>`;
}
/** What a friend's link brings: the suppliers, the new entries, the newest price date, who shares. */
export function previewParts(p: ClinkPreview) {
  const { link, match } = p;
  const sups = link.items.filter((it) => it.supplier);
  const fresh = link.items.filter((it) => !match.find((m) => m.key === it.key)?.dir_id);
  const priceAt = sups.map((it) => it.supplier.price_at).filter(Boolean).sort().at(-1) ?? null;
  const from = link.from?.name ? firstName(link.from.name) : null;
  return { sups, fresh, priceAt, from };
}
/** One item of a friend's link in words: new (where it goes), already yours, or newer prices. */
export function addInfo(it: ClinkPayloadItem, p: ClinkPreview, prices: boolean) {
  const m = p.match.find((x) => x.key === it.key) ?? null, s = it.supplier, pn = s?.items?.length ?? 0;
  if (m?.dir_id) {
    const newer = !!(s && m.price_at && s.price_at && s.price_at > m.price_at);
    const sub = [L('уже есть у вас', 'you have it'), s && m.price_at ? L(`ваши цены от ${fmtDM(m.price_at)}`, `your prices from ${fmtDM(m.price_at)}`) : null].filter(Boolean).join(', ');
    return { sub, st: prices && newer ? html`<${Hand}>${L('обновим цены', 'new prices')}<//>` : html`<${St} k="off">${L('уже есть', 'have it')}<//>` };
  }
  const sub = [`${L('в Контакты', 'to Contacts')} · ${dgName(it.grp)}`, s && prices && pn ? L(`прайс ${posN(pn)} в Заказы`, `price list of ${posN(pn)} to Orders`) : null, it.person && !it.phone ? L('без номера', 'no number') : null].filter(Boolean).join(', ');
  return { sub, st: html`<${St} k="done">${L('новый', 'new')}<//>` };
}
/** The goods toy of a shared supplier, else the entry's icon in a soft circle. */
export function PayLead({ it }: { it: ClinkPayloadItem }) {
  if (it.supplier) return html`<span class="cl-lead"><${Good} slug=${supToy(it.supplier.kind)} size=${46} shadow=${false} /></span>`;
  const ic = it.icon && ICONS[it.icon] ? it.icon : (DG_ICON as { [grp: string]: string })[it.grp] ?? 'store';
  return html`<span class="cl-ico"><${Icon} n=${ic} /></span>`;
}
export function ClinkAdd({ arg }: { arg?: string }) {
  useStore();
  const pending = D().pending_clink?.url ?? null;
  const [url, setUrl] = useState<string | null>(() => (arg === 'paste' ? null : arg ? dec(arg) : pending));
  const [pv, setPv] = useState<Prev>({ st: 'load' });
  const [prices, setPrices] = useState(true);
  const [busy, setBusy] = useState(false);
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!url) return undefined;
    let live = true;
    setPv({ st: 'load' });
    loadPreview(url).then((v) => live && setPv(v));
    return () => { live = false; };
  }, [url, n]);
  if (!canShare()) return html`<${NotYours} />`;
  if (!url) return html`<${Paste} onUrl=${(u: string) => setUrl(u)} />`;
  if (pv.st === 'load') return html`<${Wait} />`;
  if (pv.st === 'err') return html`<${PrevErr} pv=${pv} onRetry=${() => setN(n + 1)} onPaste=${() => setUrl(null)} />`;
  const { link } = pv.p;
  const { sups, fresh, priceAt, from } = previewParts(pv.p);
  const add = async () => {
    setBusy(true);
    try {
      await importLink(url, prices);
    } catch (e) { if ((e as { status?: number }).status === 410) setPv(errKind(e)); else oops(e); }
    setBusy(false);
  };
  const line = (it: ClinkPayloadItem) => { const a = addInfo(it, pv.p, prices); return html`<${RLine} key=${it.key} title=${it.name} sub=${a.sub} st=${a.st} />`; };
  return html`<${Scr}>
    <${Head} title=${L('Добавить контакты?', 'Add the contacts?')} />
    <p class="cl-sub">${[from ? L(`${from} делится из своего Hunt`, `${from} shares from their Hunt`) : L('Друг делится из своего Hunt', 'A friend shares from their Hunt'), link.created_at ? fmtDayMonth(link.created_at) : null].filter(Boolean).join(' · ')}</p>
    <${Paper}>
      <p class="cl-rt">${link.title}</p>
      ${link.note && html`<p class="cl-rq">«${link.note}»</p>`}
      ${link.items.length ? link.items.map(line) : html`<p class="cl-rq">${L('В ссылке пока пусто', 'The link is empty for now')}</p>`}
      ${priceAt && html`<p class="cl-rf">${L(`Цены от ${fmtDM(priceAt)}. Пока ссылка жива, их можно обновить ещё раз`, `Prices from ${fmtDM(priceAt)}. While the link lives, you can update them again`)}</p>`}
    <//>
    ${sups.length > 0 && html`<div class="cl-row cl-static"><span class="grow"><b>${L('Прайсы в Заказы', 'Price lists to Orders')}</b><i>${L('соберёте корзину у этих поставщиков', 'build a basket with these suppliers')}</i></span><${Switch} on=${prices} label=${L('Прайсы в Заказы', 'Price lists to Orders')} onChange=${setPrices} /></div>`}
    <${Dock}><button class="btn accent big grow" disabled=${busy || !link.items.length} onClick=${add}>${fresh.length || !link.items.length ? L('Добавить', 'Add') : L('Обновить', 'Update')}</button><button class="btn surface big" onClick=${() => { if (D().pending_clink) D().pending_clink = null; back(); }}>${L('Не надо', 'No thanks')}</button><//>
  <//>`;
}
/** The link on the Contacts screen. */
export const clinksRow = () => (canVoteRole(D()?.me?.role) ? html`<button class="card chats-row cl-dir-row" onClick=${() => go(sp('clinks'))}><span class="ic"><${Icon} n="chain" /></span><div class="grow"><b>${L('Мои ссылки', 'My links')}</b><span>${L('чем вы поделились, кто открыл и добавил', 'what you shared, who opened and added it')}</span></div><${Icon} n="chev" cls="sm muted" /></button>` : null);
// The desk (desk.ts "contact links") lays the same screens out in columns with the device; it uses these pieces and the same state.
export { flow, demoFill, entries, entryById, pickedEntries, defTitle, canShare, contactsN, posN, supToy, priceN, hcRole, shortSub, oops, Lead, Switch, Cap, RLine, Hand, itName, itemEntry, itemSub, itemSt, prettyUrl, useClinks };
export type { Choice, Entry };
