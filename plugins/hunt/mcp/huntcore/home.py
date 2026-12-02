"""Hunt core: home (split from hunt_core.py)."""
from __future__ import annotations
import json
import math
import os
import re
from typing import Any
from urllib.parse import urlparse
import httpx
from huntcore.base import ToolError
from huntcore import base as _base, deals as _deals, event_photos as _event_photos
# ---------------------------------------------------------------- wave 3: people notes

@_base.mcp.tool()
async def contact_get(contact_id: str, search_id: str | None = None) -> dict:
    """A person's card: channels, listings, notes about them from your own searches (owners, agents) and stats
    {searches, notes, reply_minutes (median time to answer us), messages}. With search_id, `notes_elsewhere` holds the
    notes written in other searches: read them before writing to a known person."""
    return await _base.api("GET", f"/api/contacts/{_base._q(contact_id)}", params={"search_id": search_id})


@_base.mcp.tool()
async def contact_note_add(contact_id: str, text: str, sentiment: int = 0, search_id: str | None = None) -> dict:
    """Add a note about an owner / agent, shared across the whole Hunt instance (every search sees it).
    sentiment: 1 good, -1 bad, 0 neutral. Short facts in the hunter's language ("recalculated per night on early
    move-out, 500k/night", "repairs at his cost, answers within an hour"). Never ID, passport or card numbers."""
    if sentiment not in (-1, 0, 1):
        raise ToolError("sentiment must be 1, 0 or -1.")
    bad = _deals.sensitive_findings(text)
    if bad:
        raise ToolError("The note contains " + "; ".join(bad) + ". Remove it.")
    return await _base.api("POST", f"/api/contacts/{_base._q(contact_id)}/notes", body=_base._clean({"text": text, "sentiment": sentiment, "search_id": search_id}))


# ---------------------------------------------------------------- wave 3: rooms and the shared budget

@_base.mcp.tool()
async def rooms_set(search_id: str, rooms: list[dict] | None, others_equal: bool = True) -> dict:
    """Split the rent by rooms (Mini App "Who pays what"). rooms: [{"name": "Master, en-suite, view", "user_id": "u_x"
    or null (shared), "share": 55}], shares are percents of the rent and add up to 100 (a shared room with a share is
    split equally). Rent expenses without their own split follow the rooms; other expenses are equal (others_equal)
    or follow shares_set. rooms=None removes the split."""
    if rooms is not None:
        if not isinstance(rooms, list) or not rooms:
            raise ToolError("rooms must be a non-empty list, or None to remove.")
        total = sum(float(r.get("share") or 0) for r in rooms if isinstance(r, dict))
        if abs(total - 100) > 1:
            raise ToolError(f"Room shares must add up to 100 (now {total:g}).")
    body = {"rooms": None if rooms is None else {"rooms": rooms, "others_equal": others_equal}}
    return await _base.api("PATCH", f"/api/searches/{_base._q(search_id)}", body=body)


@_base.mcp.tool()
async def money_mode_set(search_id: str, mode: str) -> dict:
    """How the group handles money: 'split' (default: who paid what, balances, "settle up", shares, rooms) or
    'shared' (one common wallet: the money screen shows only totals by month and category and the expense list)."""
    if mode not in ("split", "shared"):
        raise ToolError("mode must be split or shared.")
    return await _base.api("PATCH", f"/api/searches/{_base._q(search_id)}", body={"money_mode": mode})


# ---------------------------------------------------------------- wave 3: power meter

@_base.mcp.tool()
async def power_get(search_id: str, download_photos: bool = True) -> dict:
    """Power meter of the house we live in: balance now (kWh, estimated from the last reading), daily use, days_left,
    runout, last four weeks, month_kwh, and readings. A member's meter photo arrives as an instruction kind
    "meter_photo" (and a reading row kind "photo" with `photo` = KV key): with download_photos the photos waiting
    for a value are saved locally (`photo_paths`) — look at the photo, read the kWh balance on the display and record
    it with power_reading_set(photo=<key>)."""
    out = await _base.api("GET", f"/api/searches/{_base._q(search_id)}/power")
    if download_photos and isinstance(out, dict):
        waiting = [r["photo"] for r in out.get("readings") or [] if r.get("kind") == "photo" and r.get("photo")]
        out["photo_paths"] = {k: await _deals._download_media(k, "meter") for k in waiting[-3:]}
    return out


@_base.mcp.tool()
async def power_reading_set(
    search_id: str,
    kwh: float,
    kind: str = "reading",
    at: str | None = None,
    photo: str | None = None,
    amount: int | None = None,
    currency: str | None = None,
    note: str | None = None,
) -> dict:
    """Record a meter value. kind: reading (kWh balance left on a prepaid meter, e.g. read from a member's photo:
    pass its `photo` key so the photo row becomes this reading) | topup (kWh bought; amount + currency = what was paid —
    also log the money with expense_add kind power). at: when the meter showed it (ISO), default now. note: one short
    observation in the hunter's language ("most of it is the ACs at night"). Members get a DM when ≤ 3 days are left."""
    if kind not in ("reading", "topup"):
        raise ToolError("kind must be reading or topup.")
    if kwh is None or kwh < 0:
        raise ToolError("kwh must be a non-negative number.")
    body = _base._clean({"kind": kind, "kwh": kwh, "at": at, "photo": photo, "amount": amount, "currency": currency, "note": note})
    return await _base.api("POST", f"/api/searches/{_base._q(search_id)}/power", body=body)


# ---------------------------------------------------------------- wave 3: move-out and re-let

MOVEOUT_STEPS = ("notice", "keys", "video", "cleaning", "deposit")


@_base.mcp.tool()
async def moveout_set(search_id: str, date: str | None = None, steps: dict | None = None, pushback: dict | None = None, clear_pushback: bool = False) -> dict:
    """Plan the move-out of the current home (Mini App "Handing back the villa"). Omitted parts keep their values.

    Args:
        date: move-out day YYYY-MM-DD (default: the lease `moveout` date).
        steps: {notice|keys|video|cleaning|deposit: {status: done | wait | todo | info, note, date?, at?, channel?}};
            note is one line in the hunter's language ("20.11 on WhatsApp, reason and date", "Sat 21.11, waiting for
            the time from Erna"). The video step turns done by itself when a member sends the move-out video to the bot
            (document kind moveout_video); deposit falls back to the lease deposit_return date.
        pushback: when the owner pushes back: {who: "Erna", to: "Эрне" (name as the hunter would address it in
            "Draft a reply to …"), quote: "you signed for 6 months", points: talking points from the lease and the
            region rules}. The members' "Draft a reply" button sends an instruction kind "moveout_reply".
        clear_pushback: remove the pushback card.
    """
    if date and not _deals._DATE.match(date):
        raise ToolError("date must be YYYY-MM-DD.")
    for k, v in (steps or {}).items():
        if k not in MOVEOUT_STEPS:
            raise ToolError(f"Unknown step {k!r}; use {', '.join(MOVEOUT_STEPS)}.")
        if v is not None and (not isinstance(v, dict) or v.get("status", "todo") not in ("done", "wait", "todo", "info")):
            raise ToolError(f"steps.{k} must be {{status: done|wait|todo|info, note}}.")
    bad = _deals.sensitive_findings({"steps": steps, "pushback": pushback})
    if bad:
        raise ToolError("Move-out data contains " + "; ".join(bad) + ". Remove it.")
    body: dict[str, Any] = _base._clean({"date": date, "steps": steps})
    if pushback is not None or clear_pushback:
        body["pushback"] = None if clear_pushback else pushback
    return await _base.api("PUT", f"/api/searches/{_base._q(search_id)}/moveout", body=body)


@_base.mcp.tool()
async def moveout_get(search_id: str) -> dict:
    """The move-out plan with the facts merged in (lease dates, the move-out video document)."""
    return await _base.api("GET", f"/api/searches/{_base._q(search_id)}/moveout")


@_base.mcp.tool()
async def relet_set(
    search_id: str,
    date_from: str | None = None,
    date_to: str | None = None,
    price: int | None = None,
    currency: str | None = None,
    consent: str | None = None,
    consent_note: str | None = None,
    ad_text: str | None = None,
    photos: list | None = None,
    channels: list[dict] | None = None,
    status: str | None = None,
) -> dict:
    """Re-let the remaining term of the current home (Mini App "Finding someone to take over"). Omitted fields keep
    their values.

    Args:
        date_from / date_to: the remaining term (YYYY-MM-DD). price + currency: monthly price for the newcomers.
        consent: yes | asked | no | unknown (the owner's consent to a re-let; never post before "yes").
        consent_note: one line ("Erna agrees, same price for the newcomers").
        ad_text: the ad you composed from the listing and the house (hunter approves it before posting).
        photos: photo refs like the listing's photos ([{"url"|"kv"|"file_id": …}]); default the listing photos.
        channels: where it is posted: [{"kind": "telegram", "count": 6}, {"kind": "facebook", "count": 2}, {"kind": "marketplace"}].
        status: draft | posted | found | closed.
    """
    if consent and consent not in ("yes", "asked", "no", "unknown"):
        raise ToolError("consent must be yes, asked, no or unknown.")
    if status and status not in ("draft", "posted", "found", "closed"):
        raise ToolError("status must be draft, posted, found or closed.")
    for d in (date_from, date_to):
        if d and not _deals._DATE.match(d):
            raise ToolError("dates must be YYYY-MM-DD.")
    bad = _deals.sensitive_findings({"ad": ad_text, "note": consent_note})
    if bad:
        raise ToolError("The ad contains " + "; ".join(bad) + ". Remove it.")
    body = _base._clean({"date_from": date_from, "date_to": date_to, "price": price, "currency": currency, "consent": consent, "consent_note": consent_note,
                   "ad_text": ad_text, "photos": photos, "channels": channels, "status": status})
    return await _base.api("PUT", f"/api/searches/{_base._q(search_id)}/relet", body=body)


@_base.mcp.tool()
async def relet_lead_set(
    search_id: str,
    lead_id: str = "new",
    name: str | None = None,
    status: str | None = None,
    note: str | None = None,
    channel: str | None = None,
    address: str | None = None,
    contact_id: str | None = None,
) -> dict:
    """Add (lead_id="new") or update someone who answered the re-let ad. status: new | reply (they wait for our
    answer) | viewing (viewing agreed: say when, and that the owner knows) | agreed | not_suitable. note: one line
    ("viewing tomorrow 15:00, Erna knows", "only needs a month"). channel + address open their chat from the app."""
    if status and status not in ("new", "reply", "viewing", "agreed", "not_suitable"):
        raise ToolError("status must be new, reply, viewing, agreed or not_suitable.")
    if lead_id == "new" and not name:
        raise ToolError("name is required for a new lead.")
    body = _base._clean({"name": name, "status": status, "note": note, "channel": channel, "address": address, "contact_id": contact_id})
    return await _base.api("PUT", f"/api/searches/{_base._q(search_id)}/relet/leads/{_base._q(lead_id)}", body=body)


# ---------------------------------------------------------------- wave 3: contacts directory

DIR_GROUPS = ("home", "bikes", "food", "services", "health")


@_base.mcp.tool()
async def directory_get(search_id: str) -> dict:
    """Contacts directory near the home: {groups (custom), entries}. Built-in groups: home, bikes, food, services,
    health. House contacts (house_contact_set) show as the group "home". Members ask you to write to an entry with an
    instruction kind "dir_message" ("order 2 gallons of water"): draft it with draft_create (normal approval).
    `person` per entry: 1 a private person, 0 a business, null inferred (linked to a supplier or group food/bikes →
    business). Members share entries with friends by a link: contact_links_get."""
    return await _base.api("GET", f"/api/searches/{_base._q(search_id)}/directory")


@_base.mcp.tool()
async def dir_entry_set(
    search_id: str,
    entry_id: str = "new",
    group: str | None = None,
    name: str | None = None,
    subtitle: str | None = None,
    channel: str | None = None,
    address: str | None = None,
    phone: str | None = None,
    map_url: str | None = None,
    lat: float | None = None,
    lng: float | None = None,
    icon: str | None = None,
    person: int | None = None,
    delete: bool = False,
) -> dict:
    """Add or update a directory entry (bike rental, water delivery, laundry, a market, a clinic…).
    group: home | bikes | food | services | health | a custom group key (dir_group_add). subtitle: price / hours /
    what matters ("Scoopy from 1.4M/mo · delivers home"). channel: whatsapp | telegram | phone | map; address: the
    number or @handle for it; phone: for the call button (whatsapp entries call the same number); map_url or lat/lng
    for the map button. icon: a lucide name (bike, wrench, shopping-cart, fish, shirt, droplet, pill, store…).
    person: 1 = a private person (a cleaner, a driver, a nanny: shared by a contact link only with their consent),
    0 = a business (a shop, a rental, a delivery service); None leaves it as it is (a new entry is inferred: linked to a
    supplier or group food/bikes → business, else person). Set it when you know, especially for people."""
    if delete:
        if entry_id == "new":
            raise ToolError("entry_id is required to delete.")
        return await _base.api("DELETE", f"/api/searches/{_base._q(search_id)}/directory/{_base._q(entry_id)}")
    if channel and channel not in ("whatsapp", "telegram", "phone", "map"):
        raise ToolError("channel must be whatsapp, telegram, phone or map.")
    if person is not None and person not in (0, 1):
        raise ToolError("person must be 1 (a private person), 0 (a business) or None.")
    if entry_id == "new" and not name:
        raise ToolError("name is required for a new entry.")
    body = _base._clean({"grp": group, "name": name, "subtitle": subtitle, "channel": channel, "address": address, "phone": phone,
                   "map_url": map_url, "lat": lat, "lng": lng, "icon": icon, "person": person})
    return await _base.api("PUT", f"/api/searches/{_base._q(search_id)}/directory/{_base._q(entry_id)}", body=body)


@_base.mcp.tool()
async def dir_group_add(search_id: str, name: str) -> dict:
    """Add a custom group to the contacts directory (e.g. "Kids", "Sport"); returns {groups:[{key, name}]}."""
    return await _base.api("POST", f"/api/searches/{_base._q(search_id)}/directory-groups", body={"name": name})


# ---------------------------------------------------------------- contact links (share directory entries with friends)

CLINK_MAX_BYTES = 1024 * 1024
_CLINK_PATH = re.compile(r"^/c/([a-z0-9]{10,64})(?:\.json|/[A-Za-z0-9_-]{1,64})?/?$")


def _clink_url(url: str) -> str:
    """https://<host>/c/<token> (a page of one contact or the .json form is fine) → the link itself, no query."""
    u = urlparse((url or "").strip())
    m = _CLINK_PATH.match(u.path or "")
    if u.scheme.lower() not in ("https", "http") or not u.hostname or u.username or u.password or not m:
        raise ToolError("Not a Hunt contact link: expected https://<host>/c/<token>.")
    return f"{u.scheme.lower()}://{u.netloc.lower()}/c/{m.group(1)}"


def _own_server(link: str) -> bool:
    api_url = os.environ.get("HUNT_API_URL") or _base.load_config().get("api_url") or ""
    a, b = urlparse(api_url.strip()), urlparse(link)
    return bool(a.netloc) and (a.scheme.lower(), a.netloc.lower()) == (b.scheme, b.netloc)


def _cs(v: Any, n: int) -> str | None:
    return v.strip()[:n] if isinstance(v, str) and v.strip() else None


def _cn(v: Any) -> float | None:
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else None


def _clink_summary(link: str, data: Any) -> dict:
    if not isinstance(data, dict) or data.get("v") != 1 or not isinstance(data.get("items"), list):
        raise ToolError("The link did not return a Hunt contact list (payload v1).")
    frm = data.get("from") if isinstance(data.get("from"), dict) else {}
    items = []
    for it in data["items"][:100]:
        if not isinstance(it, dict) or not _cs(it.get("name"), 120):
            continue
        sup = it.get("supplier") if isinstance(it.get("supplier"), dict) else None
        supplier = None
        if sup:
            goods = [g for g in (sup.get("items") or []) if isinstance(g, dict)] if isinstance(sup.get("items"), list) else []
            supplier = _base._clean({
                "name": _cs(sup.get("name"), 120), "kind": _cs(sup.get("kind"), 40), "currency": _cs(sup.get("currency"), 8),
                "price_at": _cs(sup.get("price_at"), 32), "items": len(goods),
                "sample": [_base._clean({"name": _cs(g.get("name_ru"), 80) or _cs(g.get("name_en"), 80) or _cs(g.get("name_id"), 80),
                                         "price": _cn(g.get("price")), "unit": _cs(g.get("unit"), 20)}) for g in goods[:8]],
            })
        items.append(_base._clean({
            "key": _cs(it.get("key"), 40), "name": _cs(it.get("name"), 120), "subtitle": _cs(it.get("subtitle"), 200),
            "grp": _cs(it.get("grp"), 40), "person": bool(it.get("person")), "channel": _cs(it.get("channel"), 20),
            "address": _cs(it.get("address"), 120), "phone": _cs(it.get("phone"), 40), "supplier": supplier,
        }))
    return _base._clean({
        "url": link, "title": _cs(data.get("title"), 120), "note": _cs(data.get("note"), 500), "from": _cs(frm.get("name"), 60),
        "created_at": _cs(data.get("created_at"), 32), "count": len(items), "items": items,
        "next": "Show this to the member (who shares, the entries, how many prices). Import with contact_link_import(search_id, url, "
                "prices=…) only after their yes.",
    })


async def _clink_fetch(link: str) -> tuple[int, Any]:
    """GET <link>.json: our own server directly, any other Hunt server as a public https page (redirects checked, ≤ 1 MB)."""
    target = link + ".json"
    if _own_server(link):
        try:
            async with httpx.AsyncClient(transport=_base._TRANSPORT, timeout=15) as c:
                r = await c.get(target, headers=_base._crm_headers("", Accept="application/json"))
        except httpx.HTTPError as e:
            raise ToolError(f"Cannot read the contact link ({type(e).__name__}).")
        if len(r.content) > CLINK_MAX_BYTES:
            raise ToolError("The contact link answer is larger than 1 MB.")
        status, raw = r.status_code, r.content
    else:
        meta: dict = {}
        raw, _ctype, _final = await _event_photos._fetch_public(target, CLINK_MAX_BYTES, "application/json", ("application/json",),
                                                                "contact link", meta=meta)
        status = int(meta.get("status") or 200)
    try:
        return status, (json.loads(raw) if raw else None)
    except ValueError:
        return status, None


@_base.mcp.tool()
async def contact_links_get(search_id: str) -> dict:
    """Contact links this home shares with friends (Mini App Контакты → Поделиться): {links: [{id, token, url, title, note,
    sign, status active|revoked, opens, adds, created_at, revoked_at, items: [{id, kind dir|house, ref_id, name, person,
    prices, phone, consent asked|yes|no|null}]}]}. A link is live: its public page /c/<token> shows the chosen entries as
    they are now (prices included); an item with consent "asked" or "no" stays hidden; a revoked link answers 410 and
    what friends already added stays with them. A member creates a link in the Mini App or asks you (contact_link_create);
    revoking stays with members. Use it to find the item of a "clink_consent" instruction and to answer "did anyone open /
    add it" (opens, adds)."""
    return await _base.api("GET", f"/api/searches/{_base._q(search_id)}/contact-links")


@_base.mcp.tool()
async def contact_link_create(search_id: str, items: list[dict], title: str | None = None, note: str | None = None,
                              sign: bool = True) -> dict:
    """Create a contact link when a member asks you to share contacts ("поделись нашей едой ссылкой"): the same link as
    Mini App Контакты → Поделиться, signed by the member who owns your token. Returns {ok, link} with link.url to give them.
    items: [{kind: "dir" | "house", ref_id: <directory id dr_… | house contact id hc_…>, prices: bool (a linked
    supplier's price list goes too, default true), phone: bool (default true), consent: "ask" | "yes" | None}], ids from
    directory_get / living_get. A private person (house contacts, directory person=1) with phone=true needs consent:
    "ask" = Hunt asks them first (a clink_consent instruction arrives, the item stays hidden until their yes), "yes" only
    when the member told you the person already agreed; else phone=false (name, subtitle and note only).
    title: short, in the member's language ("Наша еда в Унгасане"); note: the member's own words only, never invented.
    sign=False shows "Друг делится" without the name and animal. Before calling, show the member what will go (entries,
    prices, the person rule) and create it after their yes."""
    if not items:
        raise ToolError("items: at least one {kind, ref_id} (directory_get / living_get).")
    clean = []
    for it in items:
        if not isinstance(it, dict) or it.get("kind") not in ("dir", "house") or not it.get("ref_id"):
            raise ToolError("each item needs kind 'dir' | 'house' and ref_id (dr_… / hc_…).")
        if it.get("consent") not in (None, "ask", "yes"):
            raise ToolError("consent must be 'ask', 'yes' or None.")
        clean.append({"kind": it["kind"], "ref_id": it["ref_id"], "prices": bool(it.get("prices", True)),
                      "phone": bool(it.get("phone", True)), "consent": it.get("consent")})
    payload: dict = {"items": clean, "sign": bool(sign)}
    if title:
        payload["title"] = title
    if note:
        payload["note"] = note
    return await _base.api("POST", f"/api/searches/{_base._q(search_id)}/contact-links", body=payload)


@_base.mcp.tool()
async def contact_link_consent(search_id: str, link_id: str, item_id: str, consent: str) -> dict:
    """Record a private person's answer to "may friends of ours get your contact?" (instruction kind "clink_consent").
    Call it only after the person answered in their own chat: consent "yes" shows them on the link's page, "no" keeps
    them hidden (the member sees it in Мои ссылки). Never "yes" on a guess, on silence or on a member's word for them.
    link_id / item_id come with the instruction, else from contact_links_get (the item with consent "asked")."""
    if consent not in ("yes", "no"):
        raise ToolError("consent must be 'yes' or 'no' (the person's own answer).")
    if not item_id:
        raise ToolError("item_id is required (contact_links_get → items with consent 'asked').")
    return await _base.api("POST", f"/api/searches/{_base._q(search_id)}/contact-links/{_base._q(link_id)}/consent",
                           body={"item_id": item_id, "consent": consent})


@_base.mcp.tool()
async def contact_link_import(search_id: str, url: str, prices: bool = True, dry_run: bool = False) -> dict:
    """Add the contacts of a Hunt contact link (https://<host>/c/<token>, from this or any other Hunt server) that a
    member forwarded to you into this home's directory. First call with dry_run=True: it reads the link's public
    list and returns {url, from, title, note, items: [{key, name, subtitle, grp, person, channel, address, phone,
    supplier: {name, items (how many prices), price_at, sample}}]} without changing anything; show it to the member
    (compare with directory_get: an entry with the same number or name is updated, not doubled) and import only after
    their yes. Then dry_run=False: new entries land in the directory, and with prices=True supplier price lists come
    too (an existing supplier's prices change only where the link's are newer). Returns {ok, added, updated, entries}.
    A revoked link: {revoked: true} (nothing to add; tell the member). Never import a link nobody in the home sent you."""
    link = _clink_url(url)
    if dry_run:
        status, data = await _clink_fetch(link)
        if status == 410:
            frm = data.get("from") if isinstance(data, dict) and isinstance(data.get("from"), dict) else {}
            return _base._clean({"url": link, "revoked": True, "from": _cs(frm.get("name"), 60),
                                 "next": "The sender revoked this link: nothing to add. Tell the member."})
        if status == 404:
            raise ToolError("No such contact link (404): check the link the member sent.")
        if status >= 400:
            raise ToolError(f"The contact link answered {status}.")
        return _clink_summary(link, data)
    return await _base.api("POST", f"/api/searches/{_base._q(search_id)}/contact-links/import",
                           body={"url": link, "prices": bool(prices)})
