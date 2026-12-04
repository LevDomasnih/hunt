"""hunt_browser: wa_groups (list WhatsApp groups, archive them muted)."""
from __future__ import annotations
import asyncio
import contextlib
import re
from playwright.async_api import Page
from playwright.async_api import Error as PWError
from playwright.async_api import TimeoutError as PWTimeout
from huntbrowser import helpers as _helpers, js as _js, pacing as _pacing, session as _session, whatsapp as _whatsapp
# ---------------------------------------------------------------- pure helpers (unit-tested)

UNREAD_RE = re.compile(r"unread|непрочитан|no le[íi]d|n[ãa]o lid|belum dibaca|ungelesen|non lu|non lett", re.I)
TIME_RE = re.compile(r"^(\d{1,2}:\d{2}(\s?[AP]M)?|yesterday|today|\d{1,2}[./]\d{1,2}[./]\d{2,4}|mon|tue|wed|thu|fri|sat|sun)", re.I)
SECTION_RE = re.compile(r"^(chats|groups|contacts|messages|groups in common|in a group with you|чаты|группы|контакты|сообщения|общие группы|в группе с вами)$", re.I)
MESSAGES_SECTION_RE = re.compile(r"^(messages|сообщения)$", re.I)
GROUP_ICON_RE = re.compile(r"default-(group|community)")
GROUP_MENU_RE = re.compile(r"^(exit group|delete group|exit community|leave community|leave group|group info|выйти из группы|удалить группу|покинуть сообщество|выйти из сообщества)$", re.I)
PERSON_MENU_RE = re.compile(r"^(block|block contact|contact info|report contact|заблокировать|данные контакта)$", re.I)
GROUP_HEADER_RE = re.compile(r"click here for group info|нажмите, чтобы открыть данные группы", re.I)
MAX_ARCHIVE_PER_CALL = 50


def parse_chat_row(raw: dict) -> dict:
    """A chat-list row as read by WA_LIST_JS (span titles, text lines, aria-labels, data-icons) → name, preview,
    time, unread, muted, group_hint (WhatsApp's default group avatar: only groups without a photo have it)."""
    titles = [t for t in raw.get("titles") or [] if t]
    lines = [s for s in raw.get("lines") or [] if s]
    icons = raw.get("icons") or []
    unread = 0
    for a in raw.get("labels") or []:
        if UNREAD_RE.search(a):
            m = re.search(r"\d[\d\s\u00a0\u202f]*", a)  # "1 562": WhatsApp groups thousands with a space
            unread = int(re.sub(r"\D", "", m.group(0))) if m else 1
            break
    community = None
    if len(titles) >= 3:
        # a group inside a community: [community, group, last message]
        community, name, preview = titles[0], titles[1], titles[2]
    else:
        name = titles[0] if titles else (lines[0] if lines else "")
        preview = titles[1] if len(titles) > 1 else None
    time = next((s for s in lines if s not in (name, community) and TIME_RE.match(s)), None)
    if preview is None:
        preview = " ".join(s for s in lines if s not in (name, time) and not s.isdigit())
    preview = preview.strip("\u202a\u202c").strip()
    return {"name": name, "community": community, "preview": preview, "time": time, "unread": unread,
            "muted": any("mute" in i and "unmute" not in i for i in icons),
            "group_hint": any(GROUP_ICON_RE.search(i) for i in icons), "tag": raw.get("tag")}


def is_section(raw: dict) -> str | None:
    """Search results put headings ("Chats", "Messages"…) between the rows; returns the heading or None."""
    lines = [s for s in raw.get("lines") or [] if s]
    if not raw.get("titles") and len(lines) == 1 and SECTION_RE.match(lines[0]):
        return lines[0]
    return None


def chat_hits(raws: list[dict]) -> list[dict]:
    """Search results without the "Messages" section (its rows carry a chat title too, but they are messages)."""
    out, in_messages = [], False
    for r in raws:
        sec = is_section(r)
        if sec:
            in_messages = bool(MESSAGES_SECTION_RE.match(sec))
            continue
        if not in_messages:
            row = parse_chat_row(r)
            if row["name"]:
                out.append(row)
    return out


def exact_hits(rows: list[dict], name: str) -> list[dict]:
    want = _helpers._norm(name)
    return [r for r in rows if _helpers._norm(r["name"]) == want]


def name_matches(name: str, query: str) -> bool:
    q = _helpers._norm(query)
    return not q or q in _helpers._norm(name)


def menu_state(items: list[str]) -> dict:
    """What a chat's context menu says: archived / muted (None = the item is missing) and the kind of chat
    (group: "Exit group"/"Delete group"/"Exit community"; person: "Block"/"Contact info"; else None)."""
    norm = [_helpers._norm(i) for i in items]
    archived = True if any(n.startswith("unarchive") or n.startswith("разархив") for n in norm) else (
        False if any(n.startswith("archive") or n.startswith("архивир") for n in norm) else None)
    muted = True if any(n.startswith("unmute") or n.startswith("включить звук") for n in norm) else (
        False if any(n.startswith("mute") or n.startswith("без звука") for n in norm) else None)
    kind = "group" if any(GROUP_MENU_RE.match(n) for n in norm) else ("person" if any(PERSON_MENU_RE.match(n) for n in norm) else None)
    return {"archived": archived, "muted": muted, "kind": kind}


def classify_chat(menu_kind: str | None = None, group_hint: bool = False, jids: list[str] | None = None,
                  header: str = "") -> tuple[str | None, str | None]:
    """Group or not, from the strongest evidence first. Message ids of a group chat end their chat part with
    @g.us (people: @c.us / @lid, channels: @newsletter). Returns (kind, evidence); (None, None) = not sure."""
    jids = [j for j in jids or [] if j]
    if menu_kind == "group":
        return "group", "menu"
    if any("@g.us" in j for j in jids):
        return "group", "messages"
    if group_hint:
        return "group", "icon"
    if menu_kind == "person":
        return "person", "menu"
    if any("@newsletter" in j for j in jids):
        return "channel", "messages"
    if jids:
        return "person", "messages"
    if GROUP_HEADER_RE.search(header or ""):
        return "group", "header"
    return None, None


def mark_community_announcements(rows: list[dict]) -> None:
    """A community's announcement group is a row named after the community (its other groups carry the community
    name as their first title); recognise it even when its context menu did not open."""
    communities = {_helpers._norm(r["community"]) for r in rows if r.get("community")}
    for r in rows:
        if not r.get("group_by") and not r.get("community") and _helpers._norm(r["name"]) in communities:
            r["group_by"] = "community"


def merge_groups(main: list[dict], archived: list[dict], query: str, limit: int) -> list[dict]:
    out, seen = [], set()
    for rows, arch in ((main, False), (archived, True)):
        for r in rows:
            key = (_helpers._norm(r["name"]), _helpers._norm(r.get("community") or ""), arch)
            if key in seen or not name_matches(r["name"], query):
                continue
            seen.add(key)
            out.append({"name": r["name"], "community": r.get("community"), "archived": arch, "muted": r["muted"], "unread": r["unread"],
                        "time": r["time"], "preview": r["preview"], "group_by": r.get("group_by")})
    return out[:limit]


# ---------------------------------------------------------------- page scripts

WA_LIST_JS = r"""
(scope) => {
  const ROWS = '[role="listitem"], [role="row"]';
  const linesOf = el => (el.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
  let root = null;
  if (scope === 'archived') {
    const pane = document.querySelector('#pane-side');
    const heads = [...document.querySelectorAll('header, [role="heading"], h1, h2')]
      .filter(h => !h.closest('#main') && linesOf(h).some(l => /^(archived|архив|в архиве)$/i.test(l)));
    for (const h of heads) {
      let el = h.parentElement;
      while (el && el !== document.body && !el.querySelector(ROWS)) el = el.parentElement;
      if (!el || el === document.body || (pane && el.contains(pane))) continue;
      root = el; break;
    }
  } else root = document.querySelector('#pane-side');
  if (!root) return null;
  document.querySelectorAll('[data-hunt-root]').forEach(e => e.removeAttribute('data-hunt-root'));
  document.querySelectorAll('[data-hunt-row]').forEach(e => e.removeAttribute('data-hunt-row'));
  root.setAttribute('data-hunt-root', scope);
  const cands = [...root.querySelectorAll(ROWS)];
  const rows = cands.filter(c => !cands.some(o => o !== c && c.contains(o)));
  return rows.map((r, i) => {
    const tag = scope + '-' + i;
    r.setAttribute('data-hunt-row', tag);
    return {tag, titles: [...r.querySelectorAll('span[title]')].map(s => s.getAttribute('title')).filter(Boolean),
            lines: linesOf(r),
            labels: [r, ...r.querySelectorAll('[aria-label]')].map(e => e.getAttribute('aria-label')).filter(Boolean),
            icons: [...new Set([...r.querySelectorAll('[data-icon]')].map(e => e.getAttribute('data-icon')))]};
  });
}
"""

WA_ROOT_SCROLL_JS = r"""
([scope, step]) => {
  const root = document.querySelector('[data-hunt-root="' + scope + '"]');
  if (!root) return null;
  const scrollable = el => { const cs = getComputedStyle(el); return /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 5; };
  let p = [root, ...root.querySelectorAll('*')].find(scrollable);
  if (!p) { p = root.parentElement; while (p && p !== document.body && !scrollable(p)) p = p.parentElement; }
  if (!p || p === document.body) return {top: 0, end: true};
  if (step === 0) { p.scrollTop = 0; return {top: 0, end: false}; }
  const before = p.scrollTop; p.scrollTop = before + p.clientHeight * 0.9;
  return {top: p.scrollTop, end: p.scrollTop === before};
}
"""

WA_MENU_JS = r"""
() => {
  document.querySelectorAll('[data-hunt-mi]').forEach(e => e.removeAttribute('data-hunt-mi'));
  const sel = '[role="menu"] [role="menuitem"], [role="menuitem"], [role="application"] li, li[role="button"]';
  const out = [], seen = new Set();
  for (const el of document.querySelectorAll(sel)) {
    if (el.closest('#main [role="row"]')) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const t = (((el.innerText || '').trim().split('\n')[0]) || el.getAttribute('aria-label') || '').trim();
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    el.setAttribute('data-hunt-mi', String(out.length));
    out.push(t);
  }
  return out;
}
"""

WA_NOTICE_JS = r"""
() => {
  // WhatsApp Web's "What's new" / tips popups: a modal with one acknowledge button and no inputs.
  document.querySelectorAll('[data-hunt-notice]').forEach(e => e.removeAttribute('data-hunt-notice'));
  const dlg = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].pop();
  if (!dlg || dlg.querySelector('input, [contenteditable="true"], [role="radio"]')) return null;
  const ok = /^(continue|ok|got it|продолжить|ок|понятно|хорошо)$/i;
  const btn = [...dlg.querySelectorAll('button, [role="button"]')].find(b => ok.test((b.innerText || '').trim()));
  if (!btn) return null;
  btn.setAttribute('data-hunt-notice', '1');
  return (dlg.innerText || '').trim().split('\n')[0].slice(0, 80);
}
"""

WA_CHIP_JS = r"""
(re) => {
  document.querySelectorAll('[data-hunt-chip]').forEach(e => e.removeAttribute('data-hunt-chip'));
  const rx = new RegExp(re, 'i');
  const el = [...document.querySelectorAll('#side button, #side [role="tab"], #side [role="button"]')]
    .filter(b => !b.closest('#pane-side') &&
      rx.test(((b.innerText || '').trim().split('\n')[0] || b.getAttribute('aria-label') || '').trim()))
    .pop();
  if (!el) return false;
  el.setAttribute('data-hunt-chip', '1');
  return true;
}
"""

WA_ARCHIVED_ENTRY_JS = r"""
() => {
  document.querySelectorAll('[data-hunt-archived]').forEach(e => e.removeAttribute('data-hunt-archived'));
  const linesOf = el => (el.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);
  const cands = [...document.querySelectorAll('#side button, #side [role="button"], #side [role="listitem"], #side [role="row"]')]
    .filter(b => /^(archived|архив|в архиве)$/i.test(linesOf(b)[0] || '') || b.querySelector('[data-icon="archived"], [data-icon^="archive-"]') && /archived|архив/i.test(b.innerText || ''));
  const el = cands.filter(c => !cands.some(o => o !== c && c.contains(o)))[0];
  if (!el) return false;
  el.setAttribute('data-hunt-archived', '1');
  return true;
}
"""

WA_ARCHIVED_BACK_JS = r"""
() => {
  document.querySelectorAll('[data-hunt-back]').forEach(e => e.removeAttribute('data-hunt-back'));
  const heads = [...document.querySelectorAll('header')].filter(h => !h.closest('#main') &&
    (h.innerText || '').split('\n').some(l => /^(archived|архив|в архиве)$/i.test(l.trim())));
  for (const h of heads) {
    const b = h.querySelector('[aria-label="Back" i], [data-icon="back"], [data-icon*="arrow-back"]');
    if (b) { (b.closest('button, [role="button"]') || b).setAttribute('data-hunt-back', '1'); return true; }
  }
  return false;
}
"""

WA_CHAT_IDS_JS = r"""
() => ({ids: [...document.querySelectorAll('#main [data-id]')].map(e => e.getAttribute('data-id')).slice(-40),
        header: ((document.querySelector('#main header') || {}).innerText || '').slice(0, 300)})
"""

DIALOG = '[role="dialog"], [data-animate-modal-popup="true"]'


# ---------------------------------------------------------------- page operations

class WAGroups:
    def __init__(self, wa: _whatsapp.WhatsApp):
        self.wa = wa

    async def _rows(self, page: Page, scope: str) -> list[dict] | None:
        return await _session.safe_eval(page, WA_LIST_JS, scope, None)

    async def dismiss_notices(self, page: Page) -> list[str]:
        """Close WhatsApp Web's informational popups ("What's new", tips): they block every click underneath."""
        closed: list[str] = []
        for _ in range(3):
            title = await _session.safe_eval(page, WA_NOTICE_JS, None, None)
            if not title:
                break
            try:
                await page.locator('[data-hunt-notice="1"]').first.click(timeout=3000)
            except (PWTimeout, PWError):
                break
            closed.append(title)
            await page.wait_for_timeout(600)
        return closed

    async def _chip(self, page: Page, pattern: str, wait_s: float = 0.0) -> bool:
        """Click a chat-list filter chip; the chips render a few seconds after the chat list, so wait_s polls."""
        found = await _session.safe_eval(page, WA_CHIP_JS, pattern, False)
        tries = int(wait_s / 0.5)
        while not found and tries > 0:
            await page.wait_for_timeout(500)
            tries -= 1
            found = await _session.safe_eval(page, WA_CHIP_JS, pattern, False)
        if not found:
            return False
        chip = page.locator('[data-hunt-chip="1"]').first
        try:
            await chip.click(timeout=3000)
        except (PWTimeout, PWError):
            # the chip strip is a horizontally scrolled row; Playwright may never see the chip as stable
            try:
                await chip.evaluate("el => el.click()")
            except PWError:
                return False
        await page.wait_for_timeout(1000)
        return True

    async def _scan(self, page: Page, scope: str, limit: int, visit=None) -> list[dict]:
        """Scroll a chat list from the top; visit(page, raw, row) is called once per new row while it is on screen."""
        seen: dict[str, dict] = {}
        await _session.safe_eval(page, WA_ROOT_SCROLL_JS, [scope, 0])
        await page.wait_for_timeout(500)
        for _ in range(60):
            raws = await self._rows(page, scope) or []
            for raw in raws:
                row = parse_chat_row(raw)
                key = row["name"] + "|" + row["preview"][:40]
                if not row["name"] or key in seen:
                    continue
                seen[key] = row
                if visit:
                    await visit(page, raw, row)
            if len([r for r in seen.values() if r.get("group_by")]) >= limit:
                break
            sc = await _session.safe_eval(page, WA_ROOT_SCROLL_JS, [scope, 1])
            if not sc or sc.get("end"):
                break
            await page.wait_for_timeout(700)
        await _session.safe_eval(page, WA_ROOT_SCROLL_JS, [scope, 0])
        return list(seen.values())

    async def menu(self, page: Page, tag: str) -> list[str]:
        """Open a chat row's context menu (right click, else the row's chevron) and return its item texts."""
        row = page.locator(f'[data-hunt-row="{tag}"]').first
        with contextlib.suppress(PWTimeout, PWError):
            await row.scroll_into_view_if_needed(timeout=3000)
            await row.click(button="right", timeout=3000)
            await page.wait_for_timeout(500)
        items = await _session.safe_eval(page, WA_MENU_JS, None, []) or []
        if items:
            return items
        with contextlib.suppress(PWTimeout, PWError):
            await row.hover(timeout=3000)
            chev = row.locator('[aria-label*="context menu" i], [data-icon="down"], [data-icon*="chevron-down"]').first
            await chev.click(timeout=2000)
            await page.wait_for_timeout(500)
        return await _session.safe_eval(page, WA_MENU_JS, None, []) or []

    async def close_menu(self, page: Page) -> None:
        if await _session.safe_eval(page, WA_MENU_JS, None, []):
            with contextlib.suppress(PWError):
                await page.keyboard.press("Escape")
                await page.wait_for_timeout(300)

    async def click_item(self, page: Page, items: list[str], pattern: str) -> bool:
        rx = re.compile(pattern, re.I)
        for i, t in enumerate(items):
            if rx.search(_helpers._norm(t)):
                try:
                    await page.locator(f'[data-hunt-mi="{i}"]').first.click(timeout=3000)
                except (PWTimeout, PWError):
                    return False
                await page.wait_for_timeout(600)
                return True
        return False

    # --- wa_groups

    async def _main_groups(self, page: Page, limit: int) -> tuple[list[dict], str | None]:
        if await self._chip(page, r"^(groups|группы)$", wait_s=15):
            rows = await self._scan(page, "main", limit, visit=_mark("filter"))
            await self._chip(page, r"^(all|все)$")
            return rows, None

        async def by_icon(page, raw, row):
            if row["group_hint"]:
                row["group_by"] = "icon"
        rows = await self._scan(page, "main", limit, visit=by_icon)
        return ([r for r in rows if r.get("group_by")],
                "WhatsApp Web's Groups filter was not found: in the main list only groups without a photo were recognised")

    async def open_archived(self, page: Page) -> bool:
        if not await _session.safe_eval(page, WA_ARCHIVED_ENTRY_JS, None, False):
            return False
        try:
            await page.locator('[data-hunt-archived="1"]').first.click(timeout=3000)
        except (PWTimeout, PWError):
            return False
        for _ in range(10):
            await page.wait_for_timeout(500)
            if await self._rows(page, "archived") is not None:
                return True
        return False

    async def close_archived(self, page: Page) -> None:
        try:
            if not await _session.safe_eval(page, WA_ARCHIVED_BACK_JS, None, False):
                raise PWError("no Back button")
            await page.locator('[data-hunt-back="1"]').first.click(timeout=2000)
        except (PWTimeout, PWError):
            with contextlib.suppress(PWError):
                await page.keyboard.press("Escape")
        await page.wait_for_timeout(500)

    async def _archived_groups(self, page: Page, limit: int) -> tuple[list[dict], str | None]:
        if not await self.open_archived(page):
            return [], "no Archived entry in the chat list (nothing archived yet, or WhatsApp Web changed its layout)"

        async def by_menu(page, raw, row):
            if row["group_hint"]:
                row["group_by"] = "icon"
                return
            if row.get("community"):
                row["group_by"] = "community"  # only groups live inside a community
                return
            items = await self.menu(page, raw["tag"])
            st = menu_state(items)
            await self.close_menu(page)
            if st["kind"] == "group":
                row["group_by"] = "menu"
        try:
            rows = await self._scan(page, "archived", limit, visit=by_menu)
        finally:
            await self.close_archived(page)
        mark_community_announcements(rows)
        return [r for r in rows if r.get("group_by")], None

    async def groups(self, page: Page, query: str = "", archived: bool | None = None, limit: int = 300) -> dict:
        await self.wa.ensure_app(page)
        await self.dismiss_notices(page)
        notes: list[str] = []
        main: list[dict] = []
        arch: list[dict] = []
        if archived is not True:
            main, note = await self._main_groups(page, limit)
            if note:
                notes.append(note)
        if archived is not False:
            arch, note = await self._archived_groups(page, limit)
            if note:
                notes.append(note)
        groups = merge_groups(main, arch, query, limit)
        return {"count": len(groups), "groups": groups, "notes": notes,
                "next": "show the names to the hunter; wa_archive(chats=[exact names]) only after their yes to that list"}

    # --- wa_archive

    async def _find(self, page: Page, name: str) -> tuple[list[dict], list[dict]]:
        await self.wa._search(page, name)
        hits = chat_hits(await self._rows(page, "main") or [])
        return exact_hits(hits, name), hits

    async def _kind_from_chat(self, page: Page, tag: str) -> tuple[str | None, str | None]:
        """Last resort: open the chat (marks it read) and look at the message ids and the header."""
        with contextlib.suppress(PWTimeout, PWError):
            await page.locator(f'[data-hunt-row="{tag}"]').first.click(timeout=3000)
        st = await self.wa.wait_state(page, {"chat"}, timeout=15)
        if st.get("state") != "chat":
            return None, None
        await page.wait_for_timeout(800)
        info = await _session.safe_eval(page, WA_CHAT_IDS_JS, None, {}) or {}
        return classify_chat(jids=info.get("ids"), header=info.get("header", ""))

    async def _mute_always(self, page: Page, items: list[str]) -> bool:
        if not await self.click_item(page, items, r"^(mute|без звука)"):
            return False
        # current WhatsApp Web: a submenu (8 hours / 1 week / Always); older: a dialog with radios
        sub = await _session.safe_eval(page, WA_MENU_JS, None, []) or []
        if any(re.match(r"^(always|всегда)$", _helpers._norm(i), re.I) for i in sub):
            if not await self.click_item(page, sub, r"^(always|всегда)$"):
                return False
            await page.wait_for_timeout(800)
            return True
        dlg = page.locator(DIALOG).last
        try:
            await dlg.wait_for(timeout=5000)
            opt = dlg.get_by_role("radio", name=re.compile(r"always|всегда", re.I))
            if await opt.count():
                await opt.first.click(timeout=3000)
            else:
                await dlg.get_by_text(re.compile(r"^\s*(always|всегда)\s*$", re.I)).first.click(timeout=3000)
            await dlg.get_by_role("button", name=re.compile(r"^\s*(mute|mute notifications|без звука)\s*$", re.I)).first.click(timeout=3000)
        except (PWTimeout, PWError):
            with contextlib.suppress(PWError):
                await page.keyboard.press("Escape")
            return False
        await page.wait_for_timeout(800)
        return True

    async def archive_one(self, page: Page, name: str, archive: bool, mute: bool) -> dict:
        exact, hits = await self._find(page, name)
        if not exact:
            return {"chat": name, "result": "not_found", "candidates": [h["name"] for h in hits[:10]]}
        out: dict = {"chat": name}
        if len(exact) > 1:
            out["note"] = f"{len(exact)} chats are named exactly like this; acted on the first one"
        row = exact[0]
        items = await self.menu(page, row["tag"])
        st = menu_state(items)
        kind, by = classify_chat(st["kind"], row["group_hint"])
        if kind is None:
            await self.close_menu(page)
            kind, by = await self._kind_from_chat(page, row["tag"])
            if kind == "group":
                exact, _ = await self._find(page, name)
                if not exact:
                    return {**out, "result": "error", "error": "the chat disappeared from the search after opening it"}
                row = exact[0]
                items = await self.menu(page, row["tag"])
                st = menu_state(items)
        if kind != "group":
            await self.close_menu(page)
            return {**out, "result": "not_group", "kind": kind,
                    "error": "not a group: people and leads stay in the main list" if kind else "could not confirm it is a group"}
        out["group_by"] = by
        if st["archived"] is None:
            await self.close_menu(page)
            return {**out, "result": "error", "error": f"the chat menu has no Archive item ({', '.join(items[:8]) or 'menu did not open'})"}
        actions: list[str] = []
        if archive and mute and st["muted"] is False:
            if not await self._mute_always(page, items):
                return {**out, "result": "error", "error": "could not mute the chat (Mute notifications → Always)"}
            actions.append("muted")
            exact, _ = await self._find(page, name)
            if not exact:
                return {**out, "result": "error", "actions": actions, "error": "lost the chat after muting it; retry"}
            items = await self.menu(page, exact[0]["tag"])
            st = menu_state(items)
        if st["archived"] != archive:
            if not await self.click_item(page, items, r"^(archive|архивир)" if archive else r"^(unarchive|разархив)"):
                await self.close_menu(page)
                return {**out, "result": "error", "actions": actions, "error": "could not click the Archive item"}
            actions.append("archived" if archive else "unarchived")
            await page.wait_for_timeout(800)
        else:
            await self.close_menu(page)
        exact, _ = await self._find(page, name)
        after = menu_state(await self.menu(page, exact[0]["tag"])) if exact else {"archived": None, "muted": None}
        await self.close_menu(page)
        out.update(actions=actions, archived=after["archived"], muted=after["muted"])
        if after["archived"] != archive or (archive and mute and after["muted"] is False):
            return {**out, "result": "error", "error": "could not confirm the new state; check with wa_groups before retrying"}
        if not actions:
            out["already"] = True
        return {**out, "result": "ok"}

    async def archive_many(self, page: Page, chats: list[str], archive: bool, mute: bool,
                           pacer: _pacing.Pacer | None = None) -> dict:
        await self.wa.ensure_app(page)
        await self.dismiss_notices(page)
        results: list[dict] = []
        stop = pacer.blocked() if pacer else None
        for i, name in enumerate(chats):
            if stop:
                results.append({"chat": name, "result": "error", "error": f"paused: {stop}"})
                continue
            if i and pacer:
                await asyncio.sleep(pacer.action_gap())
            try:
                results.append(await self.archive_one(page, name, archive, mute))
            except (PWTimeout, PWError) as e:
                results.append({"chat": name, "result": "error", "error": str(e).splitlines()[0][:200]})
            warn = await _js._limit_warning(page)
            if warn:
                if pacer:
                    pacer.block(warn)
                stop = f"WhatsApp showed a limit warning: {warn[:120]}"
        await self.wa._clear_search(page)
        done = [r for r in results if r["result"] == "ok"]
        return {"archive": archive, "mute": bool(archive and mute), "ok": len(done), "count": len(results),
                "results": results, "limit_warning": stop}


def _mark(by: str):
    async def visit(page, raw, row):
        row["group_by"] = by
    return visit
