"""Offline tests for hunt_browser: pure helpers + WhatsApp send/verify/history logic against a local
fixture that mimics the WhatsApp Web DOM (served at https://web.whatsapp.com via request routing, so
nothing goes to the network). Needs an installed Playwright Chromium; skipped otherwise."""
import asyncio
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

pytest.importorskip("playwright")
import hunt_browser  # noqa: E402,F401  (registers every tool)
from huntbrowser import base as hb_base  # noqa: E402
from huntbrowser import chromium as hb_chromium  # noqa: E402
from huntbrowser import helpers as hb_helpers  # noqa: E402
from huntbrowser import instagram as hb_instagram  # noqa: E402
from huntbrowser import login as hb_login  # noqa: E402
from huntbrowser import messenger as hb_messenger  # noqa: E402
from huntbrowser import pacing as hb_pacing  # noqa: E402
from huntbrowser import session as hb_session  # noqa: E402
from huntbrowser import wa_groups as hb_wa_groups  # noqa: E402
from huntbrowser import whatsapp as hb_whatsapp  # noqa: E402
from playwright.async_api import async_playwright  # noqa: E402

FIXTURE = (Path(__file__).parent / "fixtures" / "wa_web.html").read_text(encoding="utf-8")
PHONE = "6281234567890"


# ---------------------------------------------------------------- pure helpers

def test_phone_digits():
    assert hb_helpers.phone_digits("+62 812-3456-7890") == PHONE
    assert hb_helpers.phone_digits("https://wa.me/6281234567890") == PHONE
    assert hb_helpers.phone_digits("6281234567890@s.whatsapp.net") == PHONE
    assert hb_helpers.phone_digits("https://web.whatsapp.com/send?phone=6281234567890") == PHONE
    assert hb_helpers.phone_digits("Made Villa Canggu") is None
    assert hb_helpers.phone_digits("123") is None


def test_header_check_number_display_and_mismatch():
    ok = hb_helpers.header_check("+62 812-3456-7890", "", PHONE, None)
    assert ok == {"ok": True, "by": "number"}
    biz = hb_helpers.header_check("Bali Villas Agency ✅", "Bali Villas Agency ✅ business account", PHONE, "bali villas agency")
    assert biz["ok"] and biz["by"] == "display"
    bad = hb_helpers.header_check("Bali Villas Agency", "", PHONE, None)
    assert not bad["ok"] and "expect_display" in bad["reason"]
    wrong = hb_helpers.header_check("+62 811-0000-0000", "", PHONE, "Ketut")
    assert not wrong["ok"]


def test_same_text_tolerates_time_ticks_and_emoji():
    assert hb_helpers.same_text("hi! is it free from Nov 22?\n10:21", "hi! is it free from Nov 22?")
    assert hb_helpers.same_text("hello  there 🙏‎ 10:21 ✓✓", "hello there 🙏")
    assert hb_helpers.same_text("line one line two 10:00", "line one\nline two")
    assert not hb_helpers.same_text("something else", "hi! is it free?")
    assert not hb_helpers.same_text("anything", "")


def test_quiet_hours_overnight_and_dict():
    qh = hb_helpers.parse_quiet_hours("21:00-08:00")
    assert qh == (21 * 60, 8 * 60)
    assert hb_helpers.in_quiet_hours(datetime(2026, 11, 19, 23, 0), qh)
    assert hb_helpers.in_quiet_hours(datetime(2026, 11, 19, 7, 59), qh)
    assert not hb_helpers.in_quiet_hours(datetime(2026, 11, 19, 12, 0), qh)
    assert hb_helpers.parse_quiet_hours({"start": "13:00", "end": "14:30"}) == (780, 870)
    assert hb_helpers.parse_quiet_hours("off") is None


def _pacer(tmp_path, now, **limits):
    p = hb_pacing.Pacer("whatsapp", "t", state_path=tmp_path / "pacing.json", now=lambda: now)
    p.qh = None
    p.limits.update(limits)
    return p


def test_pacer_interval_cap_quiet_and_block(tmp_path):
    t0 = datetime(2026, 11, 19, 12, 0, tzinfo=timezone.utc)
    p = _pacer(tmp_path, t0, min_interval_s=20, min_interval_new_s=150, daily_new_cap=2)
    asyncio.run(p.check(new_chat=True))
    p.record("a", True)
    with pytest.raises(hb_pacing.Paced) as e:  # 150 s between new chats > 30 s inline wait
        asyncio.run(p.check(new_chat=True))
    assert e.value.retry_after > t0
    later = _pacer(tmp_path, t0 + timedelta(minutes=5), daily_new_cap=2)
    asyncio.run(later.check(new_chat=True))
    later.record("b", True)
    capped = _pacer(tmp_path, t0 + timedelta(minutes=10), daily_new_cap=2)
    with pytest.raises(hb_pacing.Paced, match="daily cap"):
        asyncio.run(capped.check(new_chat=True))
    asyncio.run(capped.check(new_chat=False))  # replies are still fine
    quiet = _pacer(tmp_path, datetime(2026, 11, 19, 22, 30))
    quiet.qh = hb_helpers.parse_quiet_hours("21:00-08:00")
    with pytest.raises(hb_pacing.Paced, match="quiet hours"):
        asyncio.run(quiet.check(new_chat=False))
    capped.block("You're approaching the limit")
    with pytest.raises(hb_pacing.Paced, match="limit warning"):
        asyncio.run(_pacer(tmp_path, t0 + timedelta(minutes=11)).check(new_chat=False))


def test_pacer_reads_config(tmp_path, monkeypatch):
    cfg = Path(hb_base.config_dir())
    cfg.mkdir(parents=True, exist_ok=True)
    (cfg / "config.json").write_text(json.dumps({"browser": {"quiet_hours": {"start": "22:00", "end": "07:00", "tz": "Asia/Makassar"},
                                                            "pacing": {"whatsapp": {"daily_new_cap": 3}}}}))
    p = hb_pacing.Pacer("whatsapp", "main", state_path=tmp_path / "p.json")
    assert p.limits["daily_new_cap"] == 3 and p.limits["min_interval_s"] == 20
    assert p.qh == (22 * 60, 7 * 60) and str(p.tz) == "Asia/Makassar"


def test_convert_cookies_filters_domains():
    raw = [{"name": "c_user", "value": "100", "domain": ".facebook.com", "path": "/", "expirationDate": 1893456000,
            "secure": True, "httpOnly": False, "sameSite": "no_restriction"},
           {"name": "xs", "value": "secret", "domain": ".facebook.com", "httpOnly": True, "sameSite": "lax"},
           {"name": "other", "value": "1", "domain": ".example.com"}]
    out = hb_login.convert_cookies(raw, "messenger")
    assert [c["name"] for c in out] == ["c_user", "xs"]
    assert out[0]["sameSite"] == "None" and out[0]["expires"] == 1893456000
    assert hb_login.convert_cookies({"cookies": raw}, "instagram") == []


def test_peer_parsers():
    assert hb_messenger.fb_thread_id("https://web.facebook.com/messages/e2ee/t/123456/") == ("123456", True)
    assert hb_messenger.fb_thread_id("https://m.me/villa.bali") == ("villa.bali", False)
    assert hb_instagram.ig_peer("https://www.instagram.com/direct/t/340282366841710300949128123456789/") == ("340282366841710300949128123456789", None)
    assert hb_instagram.ig_peer("@bali.villa_rent") == (None, "bali.villa_rent")
    assert hb_instagram.ig_peer("https://instagram.com/bali.villa/") == (None, "bali.villa")


def test_ig_item_mapping():
    viewer = "42"
    img = {"item_id": "1", "user_id": 7, "timestamp": 1763540000000000, "item_type": "media",
           "media": {"image_versions2": {"candidates": [{"url": "s.jpg", "width": 100, "height": 100},
                                                        {"url": "big.jpg", "width": 1080, "height": 1350}]}}}
    m = hb_instagram.ig_item(img, viewer)
    assert m["dir"] == "in" and m["media"][0]["image_url"] == "big.jpg" and m["time"].startswith("2025")
    t = hb_instagram.ig_item({"item_id": "2", "user_id": 42, "timestamp": 1763540000000000, "item_type": "text", "text": "hi"}, viewer)
    assert t["dir"] == "out" and t["text"] == "hi"


def test_find_chromium_never_downloads(tmp_path, monkeypatch):
    monkeypatch.delenv("HUNT_CHROMIUM", raising=False)
    found = hb_chromium.find_chromium(tmp_path / "empty")
    assert found["full"] is None and found["shell"] is None
    assert "never downloads" in hb_chromium.chromium_missing_message(found["root"])


# ---------------------------------------------------------------- WhatsApp against the DOM fixture

def run_wa(cfg: dict, fn):
    async def main():
        found = hb_chromium.find_chromium()
        exe = found["full"] or found["shell"]
        if not exe:
            pytest.skip("no Playwright Chromium installed")
        async with async_playwright() as p:
            browser = await p.chromium.launch(executable_path=exe, headless=True)
            try:
                ctx = await browser.new_context(viewport={"width": 1280, "height": 900})
                await ctx.add_init_script(f"window.__WA = {json.dumps(cfg)};")
                await ctx.route("https://web.whatsapp.com/**",
                                lambda r: r.fulfill(status=200, content_type="text/html", body=FIXTURE))
                await ctx.route(lambda url: not url.startswith("https://web.whatsapp.com"), lambda r: r.abort())
                page = await ctx.new_page()
                page.set_default_timeout(8000)
                return await fn(page)
            finally:
                await browser.close()
    return asyncio.run(main())


def fast_pacer(tmp_path):
    p = hb_pacing.Pacer("whatsapp", "t", state_path=tmp_path / "pacing.json")
    p.qh = None
    p.limits.update(min_interval_s=0, min_interval_new_s=0, daily_new_cap=50)
    return p


async def outgoing(page):
    return [r for r in await hb_whatsapp.WhatsApp().rows(page) if r["dir"] == "out"]


def test_send_new_chat_verified_by_number(tmp_path):
    pacer = fast_pacer(tmp_path)

    async def go(page):
        res = await hb_whatsapp.WhatsApp().send(page, "+62 812-3456-7890", "hi! saw your villa, is it free from Nov 22?", pacer=pacer)
        return res, await outgoing(page)

    res, outs = run_wa({}, go)
    assert res["status"] == "sent" and res["sent"] is True
    assert res["verified_by"] == "number" and res["new_chat"] is True
    assert len(outs) == 1 and outs[0]["text"] == "hi! saw your villa, is it free from Nov 22?"
    assert pacer.summary()["new_chats_today"] == 1


def test_send_multiline_into_existing_chat(tmp_path):
    text = "thanks!\ncan we come at 3pm tomorrow?"

    async def go(page):
        res = await hb_whatsapp.WhatsApp().send(page, PHONE, text, pacer=fast_pacer(tmp_path))
        return res, await outgoing(page)

    res, outs = run_wa({"rows": [{"dir": "in", "text": "yes it is free"}]}, go)
    assert res["status"] == "sent" and res["new_chat"] is False
    assert outs[-1]["text"] == text


def test_wrong_header_blocks_send():
    async def go(page):
        res = await hb_whatsapp.WhatsApp().send(page, PHONE, "hello")
        return res, await outgoing(page), await page.locator("#box").inner_text()

    res, outs, box = run_wa({"header": "Some Other Villa"}, go)
    assert res["status"] == "wrong_chat" and res["sent"] is False
    assert outs == [] and box == ""


def test_business_account_matches_expect_display():
    async def go(page):
        return await hb_whatsapp.WhatsApp().send(page, PHONE, "hello", expect_display="bali villas agency")

    res = run_wa({"header": "Bali Villas Agency ✅"}, go)
    assert res["status"] == "sent" and res["verified_by"] == "display"


def test_page_reload_right_after_send_is_still_verified():
    async def go(page):
        return await hb_whatsapp.WhatsApp().send(page, PHONE, "reload test")

    res = run_wa({"sendMode": "reload"}, go)
    assert res["status"] == "sent"


def test_unverifiable_send_is_unknown_not_retried(tmp_path):
    pacer = fast_pacer(tmp_path)

    async def go(page):
        res = await hb_whatsapp.WhatsApp().send(page, PHONE, "lost message", pacer=pacer)
        return res, await outgoing(page)

    res, outs = run_wa({"sendMode": "noop"}, go)
    assert res["status"] == "unknown" and res["reason"] == hb_base.UNKNOWN and res["sent"] is None
    assert outs == []
    assert pacer.summary()["new_chats_today"] == 1  # counted: it may have gone out


def test_clock_icon_is_sent_pending():
    res = run_wa({"sendMode": "pending"}, lambda page: hb_whatsapp.WhatsApp().send(page, PHONE, "queued"))
    assert res["status"] == "sent_pending" and res["sent"] is True


def test_invalid_number_is_no_chat():
    res = run_wa({"invalid": True}, lambda page: hb_whatsapp.WhatsApp().send(page, PHONE, "hello"))
    assert res["status"] == "no_chat" and res["sent"] is False


def test_duplicate_guard():
    cfg = {"rows": [{"dir": "in", "text": "ok"}, {"dir": "out", "text": "see you at 3"}]}
    res = run_wa(cfg, lambda page: hb_whatsapp.WhatsApp().send(page, PHONE, "see you at 3"))
    assert res["status"] == "already_sent"


def test_paced_before_typing(tmp_path):
    t0 = datetime.now().astimezone()
    pacer = hb_pacing.Pacer("whatsapp", "t", state_path=tmp_path / "pacing.json", now=lambda: t0)
    pacer.qh = None
    pacer.limits.update(min_interval_s=0, min_interval_new_s=600, daily_new_cap=50)
    pacer.record("someone-else", True)

    async def go(page):
        with pytest.raises(hb_pacing.Paced):
            await hb_whatsapp.WhatsApp().send(page, PHONE, "hello", pacer=pacer)
        return await page.locator("#box").inner_text()

    assert run_wa({}, go) == ""


def test_history_scrolls_to_start():
    cfg = {"older": 12, "rows": [{"dir": "in", "text": "hi"}, {"dir": "out", "text": "hello"}]}

    async def go(page):
        return await hb_whatsapp.WhatsApp().history(page, PHONE, limit=200)

    res = run_wa(cfg, go)
    msgs = [m for m in res["messages"] if m["dir"] != "system"]
    assert res["verified"] and res["complete"]
    assert len(msgs) == 14
    assert msgs[0]["text"] == "older message 1" and msgs[11]["text"] == "older message 12" and msgs[-1] == {**msgs[-1], "dir": "out", "text": "hello"}
    assert msgs[-2]["sender"] == "Landlord" and msgs[-2]["time"].endswith("11/19/2026")


def test_inbox_unread_and_missed_calls():
    cfg = {"chats": [{"name": "+62 812-3456-7890", "preview": "is it still free?", "unread": 2},
                     {"name": "Made", "preview": "Missed voice call", "missed": True},
                     {"name": "Old chat", "preview": "thanks"}]}

    async def go(page):
        await page.goto("https://web.whatsapp.com/")
        return await hb_whatsapp.WhatsApp().inbox(page, 30)

    res = run_wa(cfg, go)
    names = {c["name"]: c for c in res["chats"]}
    assert set(names) == {"+62 812-3456-7890", "Made"}
    assert names["+62 812-3456-7890"]["unread"] == 2 and names["+62 812-3456-7890"]["number"] == PHONE
    assert names["Made"]["missed_call"] and res["missed_calls"] == ["Made"]


def test_logged_out_reports_login_needed_and_saves_qr(tmp_path):
    async def go(page):
        wa = hb_whatsapp.WhatsApp()
        with pytest.raises(hb_session.LoginNeeded):
            await wa.ensure_app(page, timeout=10)
        return await wa.qr_snapshot(page, tmp_path / "qr.png")

    assert run_wa({"loggedOut": True}, go) is True
    assert (tmp_path / "qr.png").read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"


def test_media_saves_full_size_from_viewer(tmp_path):
    async def go(page):
        return await hb_whatsapp.WhatsApp().media(page, PHONE, tmp_path, limit=5)

    res = run_wa({"images": 2}, go)
    assert len(res["files"]) == 2 and not any("_thumb" in f for f in res["files"])
    data = Path(res["files"][0]).read_bytes()
    assert data[:4] == b"\x89PNG" and int.from_bytes(data[16:20], "big") == 1200  # viewer image, not the thumbnail


# ---------------------------------------------------------------- WhatsApp groups: list and archive

def test_parse_chat_row_unread_muted_group_icon():
    raw = {"tag": "main-3", "titles": ["Canggu Rooms Board", "Wayan: 2 rooms free from Jan"],
           "lines": ["Canggu Rooms Board", "10:21", "Wayan: 2 rooms free from Jan", "4"],
           "labels": ["4 unread messages"], "icons": ["default-group", "muted"]}
    row = hb_wa_groups.parse_chat_row(raw)
    assert row == {"name": "Canggu Rooms Board", "community": None, "preview": "Wayan: 2 rooms free from Jan",
                   "time": "10:21", "unread": 4,
                   "muted": True, "group_hint": True, "tag": "main-3"}
    bare = hb_wa_groups.parse_chat_row({"lines": ["Made", "Yesterday", "ok see you", "2"], "icons": ["msg-dblcheck"]})
    assert bare["name"] == "Made" and bare["time"] == "Yesterday" and bare["preview"] == "ok see you"
    assert not bare["muted"] and not bare["group_hint"] and bare["unread"] == 0


def test_parse_chat_row_community_group_and_thousands():
    raw = {"tag": "main-0", "titles": ["Island Homes Hub", "North Coast Rentals", "\u202a11 photos\u202c"],
           "lines": ["Island Homes Hub", "12:28", "Непрочитанные сообщения: 1 562", "North Coast Rentals", "999+", "~Nay", ":", "11 photos"],
           "labels": ["Непрочитанные сообщения: 1 562"], "icons": []}
    row = hb_wa_groups.parse_chat_row(raw)
    assert (row["name"], row["community"], row["preview"], row["time"], row["unread"]) == (
        "North Coast Rentals", "Island Homes Hub", "11 photos", "12:28", 1562)
    main = [row, dict(row, name="South Coast Rentals"), dict(row)]
    merged = hb_wa_groups.merge_groups(main, [], "", 10)
    assert [g["name"] for g in merged] == ["North Coast Rentals", "South Coast Rentals"]
    assert merged[0]["community"] == "Island Homes Hub"


def test_live_whatsapp_russian_menus_and_announcements():
    st = hb_wa_groups.menu_state(["Архивировать чат", "Без звука", "Очистить чат", "Покинуть сообщество"])
    assert st == {"archived": False, "muted": False, "kind": "group"}
    assert hb_wa_groups.menu_state(["Разархивировать чат", "Выйти из\xa0группы"])["kind"] == "group"
    assert hb_wa_groups.is_section({"lines": ["Общие группы"]}) == "Общие группы"
    rows = [{"name": "North Coast Rentals", "community": "Island Homes Hub", "group_by": "community"},
            {"name": "Island Homes Hub", "community": None},
            {"name": "Made", "community": None}]
    hb_wa_groups.mark_community_announcements(rows)
    assert [r.get("group_by") for r in rows] == ["community", "community", None]


def test_chat_hits_skip_messages_section_and_exact_match():
    raws = [{"lines": ["Chats"]},
            {"titles": ["Bukit Villas Rent"], "lines": ["Bukit Villas Rent", "10:00"], "tag": "main-1"},
            {"titles": ["Bukit Villas Rent 2"], "lines": ["Bukit Villas Rent 2", "09:00"], "tag": "main-2"},
            {"lines": ["Messages"]},
            {"titles": ["Bukit Villas Rent", "who knows bukit villas rent prices?"], "lines": ["Bukit Villas Rent"], "tag": "main-4"}]
    hits = hb_wa_groups.chat_hits(raws)
    assert [h["tag"] for h in hits] == ["main-1", "main-2"]
    assert [h["tag"] for h in hb_wa_groups.exact_hits(hits, "  bukit villas RENT ")] == ["main-1"]
    assert hb_wa_groups.name_matches("Bali Long Term Rent ✅", "term rent") and hb_wa_groups.name_matches("x", "")
    assert not hb_wa_groups.name_matches("Surf buddies", "rent")


def test_menu_state_and_classify_chat():
    st = hb_wa_groups.menu_state(["Archive chat", "Mute notifications", "Pin chat", "Exit group", "Delete chat"])
    assert st == {"archived": False, "muted": False, "kind": "group"}
    st = hb_wa_groups.menu_state(["Unarchive chat", "Unmute notifications", "Block", "Delete chat"])
    assert st == {"archived": True, "muted": True, "kind": "person"}
    assert hb_wa_groups.menu_state(["Pin chat"]) == {"archived": None, "muted": None, "kind": None}
    assert hb_wa_groups.classify_chat("group") == ("group", "menu")
    assert hb_wa_groups.classify_chat(None, jids=["false_120363000000000001@g.us_3EB0_62811@c.us"]) == ("group", "messages")
    assert hb_wa_groups.classify_chat(None, group_hint=True) == ("group", "icon")
    assert hb_wa_groups.classify_chat("person", jids=[]) == ("person", "menu")
    assert hb_wa_groups.classify_chat(None, jids=["false_62811@c.us_3EB0"]) == ("person", "messages")
    assert hb_wa_groups.classify_chat(None, jids=["false_1203@newsletter_99"]) == ("channel", "messages")
    assert hb_wa_groups.classify_chat(None, header="Ubud Rooms\nclick here for group info") == ("group", "header")
    assert hb_wa_groups.classify_chat(None) == (None, None)


def test_merge_groups_query_and_limit():
    row = {"preview": "", "time": None, "unread": 0, "muted": False}
    main = [{**row, "name": "Bali Rent Board", "group_by": "filter"}, {**row, "name": "Surf buddies", "group_by": "filter"}]
    arch = [{**row, "name": "Canggu Rent Daily", "muted": True, "group_by": "menu"}]
    got = hb_wa_groups.merge_groups(main, arch, "rent", 10)
    assert [(g["name"], g["archived"], g["muted"]) for g in got] == [("Bali Rent Board", False, False), ("Canggu Rent Daily", True, True)]
    assert len(hb_wa_groups.merge_groups(main, arch, "", 2)) == 2


def test_action_gap_and_blocked(tmp_path):
    p = _pacer(tmp_path, datetime(2026, 11, 19, 12, 0, tzinfo=timezone.utc), action_interval_s=4)
    assert 4 <= p.action_gap() <= 6 and p.blocked() is None
    p.limits["action_interval_s"] = 0
    assert p.action_gap() == 0
    p.block("approaching the limit")
    assert "approaching" in p.blocked()


GROUP_CHATS = [
    {"name": "Bali Rent Board", "preview": "Made: villa 3br Pererenan", "group": True, "unread": 3},
    {"name": "Canggu Rooms", "preview": "room free", "group": True, "photo": False, "muted": True},
    {"name": "Ketut", "preview": "see you at 3"},
    {"name": "Ubud Ads", "preview": "yoga", "group": True, "archived": True, "muted": True},
    {"name": "Old landlord", "preview": "thanks", "archived": True},
]


def test_wa_groups_lists_main_and_archived_groups_only():
    async def go(page):
        g = hb_wa_groups.WAGroups(hb_whatsapp.WhatsApp())
        both = await g.groups(page)
        only_arch = await g.groups(page, archived=True)
        rent = await g.groups(page, query="RENT", archived=False)
        state = await page.evaluate("() => ({chip: document.querySelector('#chips') && 1, drawer: !!document.getElementById('drawer'), rows: document.querySelectorAll('#pane-side [role=listitem]').length})")
        return both, only_arch, rent, state

    both, only_arch, rent, state = run_wa({"chats": GROUP_CHATS}, go)
    names = {g["name"]: g for g in both["groups"]}
    assert set(names) == {"Bali Rent Board", "Canggu Rooms", "Ubud Ads"}
    assert names["Bali Rent Board"] == {**names["Bali Rent Board"], "archived": False, "unread": 3, "muted": False, "group_by": "filter"}
    assert names["Canggu Rooms"]["muted"] and names["Ubud Ads"]["archived"] and names["Ubud Ads"]["group_by"] == "menu"
    assert [g["name"] for g in only_arch["groups"]] == ["Ubud Ads"]
    assert [g["name"] for g in rent["groups"]] == ["Bali Rent Board"]
    assert not state["drawer"] and state["rows"] == 3  # Archived drawer closed, filter back on All (3 unarchived chats)


def test_wa_groups_without_filter_falls_back_to_icon():
    async def go(page):
        return await hb_wa_groups.WAGroups(hb_whatsapp.WhatsApp()).groups(page, archived=False)

    res = run_wa({"chats": GROUP_CHATS, "noChips": True}, go)
    assert [g["name"] for g in res["groups"]] == ["Canggu Rooms"] and "Groups filter" in res["notes"][0]


def test_wa_archive_mutes_archives_and_refuses_people(tmp_path):
    pacer = fast_pacer(tmp_path)
    pacer.limits["action_interval_s"] = 0

    async def go(page):
        g = hb_wa_groups.WAGroups(hb_whatsapp.WhatsApp())
        res = await g.archive_many(page, ["Bali Rent Board", "Ketut", "Nope Group", "Ubud Ads"], True, True, pacer)
        return res, await page.evaluate("() => window.__chats.map(c => [c.name, !!c.archived, c.muted || false])")

    res, chats = run_wa({"chats": GROUP_CHATS}, go)
    by = {r["chat"]: r for r in res["results"]}
    assert by["Bali Rent Board"]["result"] == "ok" and by["Bali Rent Board"]["actions"] == ["muted", "archived"]
    assert by["Bali Rent Board"]["archived"] is True and by["Bali Rent Board"]["muted"] is True
    assert by["Ketut"]["result"] == "not_group" and by["Ketut"]["kind"] == "person"
    assert by["Nope Group"]["result"] == "not_found"
    assert by["Ubud Ads"]["result"] == "ok" and by["Ubud Ads"].get("already") is True
    assert res["ok"] == 2 and res["limit_warning"] is None
    state = {n: (a, m) for n, a, m in chats}
    assert state["Bali Rent Board"] == (True, "always") and state["Ketut"] == (False, False)


def test_wa_archive_unarchive_and_open_chat_check(tmp_path):
    pacer = fast_pacer(tmp_path)
    pacer.limits["action_interval_s"] = 0
    cfg = {"chats": [{"name": "Ubud Ads", "preview": "yoga", "group": True, "archived": True, "muted": True},
                     {"name": "Seminyak Rooms", "preview": "free", "group": True, "menuKind": False},
                     {"name": "Wayan", "preview": "hi", "menuKind": False}]}

    async def go(page):
        g = hb_wa_groups.WAGroups(hb_whatsapp.WhatsApp())
        back = await g.archive_many(page, ["Ubud Ads"], False, True, pacer)
        checked = await g.archive_many(page, ["Seminyak Rooms", "Wayan"], True, False, pacer)
        return back, checked, await page.evaluate("() => window.__chats.map(c => [c.name, !!c.archived, c.muted || false])")

    back, checked, chats = run_wa(cfg, go)
    assert back["results"][0]["result"] == "ok" and back["results"][0]["actions"] == ["unarchived"]
    sem, way = checked["results"]
    assert sem["result"] == "ok" and sem["group_by"] == "messages" and sem["actions"] == ["archived"]
    assert way["result"] == "not_group" and way["kind"] == "person"
    state = {n: (a, m) for n, a, m in chats}
    assert state == {"Ubud Ads": (False, True), "Seminyak Rooms": (True, False), "Wayan": (False, False)}


def test_wa_archive_stops_after_limit_warning(tmp_path):
    pacer = fast_pacer(tmp_path)
    pacer.block("approaching the limit")

    async def go(page):
        return await hb_wa_groups.WAGroups(hb_whatsapp.WhatsApp()).archive_many(page, ["Bali Rent Board"], True, True, pacer)

    res = run_wa({"chats": GROUP_CHATS}, go)
    assert res["results"][0]["result"] == "error" and "paused" in res["results"][0]["error"] and res["ok"] == 0


def test_wa_group_tools_registered():
    names = {t.name for t in asyncio.run(hb_base.mcp.list_tools())}
    assert {"wa_groups", "wa_archive"} <= names
