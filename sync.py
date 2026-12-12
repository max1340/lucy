#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Lucy — синхронизация календаря Moodle (.ics) для GitHub Pages.

Читает MOODLE_ICS_URL из окружения, скачивает iCal-экспорт Moodle,
разбирает события и сохраняет:
  * calendar.ics  — очищенный валидный календарь для подписки;
  * summary.json  — статус синхронизации и события на 14 дней вперёд.

Только стандартная библиотека Python 3.9+ (zoneinfo). На системах без
системной базы часовых поясов (Windows) помогает пакет tzdata из
requirements.txt; без него используется запасной разбор VTIMEZONE.

Секретная ссылка Moodle (с authtoken) никогда не записывается в файлы —
в summary.json попадает только имя хоста.
"""

import hashlib
import html
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

try:
    from zoneinfo import ZoneInfo
except ImportError:  # Python < 3.9
    ZoneInfo = None

WINDOW_DAYS = 14
CALENDAR_FILE = "calendar.ics"
SUMMARY_FILE = "summary.json"
CALNAME = "Moodle (Lucy)"
PRODID = "-//Lucy//Moodle Calendar Sync//RU"
UTC = timezone.utc

EMPTY_CALENDAR = (
    "BEGIN:VCALENDAR\r\n"
    "VERSION:2.0\r\n"
    "PRODID:" + PRODID + "\r\n"
    "CALSCALE:GREGORIAN\r\n"
    "METHOD:PUBLISH\r\n"
    "X-WR-CALNAME:" + CALNAME + "\r\n"
    "END:VCALENDAR\r\n"
)


def iso_z(dt):
    """datetime -> строка ISO 8601 в UTC, например 2026-12-13T09:00:00Z."""
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def fetch_ics(url):
    scheme = urllib.parse.urlsplit(url).scheme.lower()
    if scheme not in ("http", "https", "file"):
        raise ValueError("поддерживаются только ссылки http(s)://, получено '%s://'" % scheme)
    req = urllib.request.Request(
        url, headers={"User-Agent": "Mozilla/5.0 (compatible; LucyCalendarSync/1.0)"}
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        raw = resp.read()
    return raw.decode("utf-8-sig", errors="replace")


def unfold(text):
    """iCal: нормализуем переводы строк и склеиваем перенесённые строки."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    return re.sub(r"\n[ \t]", "", text)


def split_unquoted(s, sep):
    """Разбить строку по разделителю, игнорируя разделители в кавычках."""
    parts, buf, quoted = [], [], False
    for ch in s:
        if ch == '"':
            quoted = not quoted
            buf.append(ch)
        elif ch == sep and not quoted:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    parts.append("".join(buf))
    return parts


def parse_property(line):
    """'NAME;PARAM=V:value' -> (NAME, {PARAM: V}, value) или None."""
    parts = split_unquoted(line, ":")
    if len(parts) < 2:
        return None
    head = parts[0]
    value = ":".join(parts[1:])
    head_parts = split_unquoted(head, ";")
    name = head_parts[0].strip().upper()
    params = {}
    for p in head_parts[1:]:
        k, _, v = p.partition("=")
        if k:
            params[k.strip().upper()] = v.strip().strip('"')
    return name, params, value


def unescape_text(value):
    """Обратные экранирования iCal: \\n, \\,, \\;, \\\\."""
    return re.sub(
        r"\\([nN,;\\])",
        lambda m: "\n" if m.group(1) in ("n", "N") else m.group(1),
        value,
    )


def strip_html(text):
    """Moodle кладёт HTML в DESCRIPTION — оставляем только текст."""
    text = re.sub(r"(?i)<br\s*/?>", "\n", text)
    text = re.sub(r"(?i)</(p|div|li|tr|h[1-6])>", "\n", text)
    text = re.sub(r"<[^>]*>", "", text)
    text = html.unescape(text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n", text)
    return text.strip()


def parse_duration(value):
    m = re.fullmatch(
        r"([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?",
        value.strip(),
    )
    if not m:
        return None
    sign = -1 if m.group(1) == "-" else 1
    weeks, days, hours, minutes, seconds = (int(g or 0) for g in m.groups()[1:])
    return sign * timedelta(weeks=weeks, days=days, hours=hours, minutes=minutes, seconds=seconds)


def parse_utc_offset(value):
    m = re.fullmatch(r"([+-])(\d{2})(\d{2})(\d{2})?", value.strip())
    if not m:
        return None
    sign = 1 if m.group(1) == "+" else -1
    return timezone(sign * timedelta(hours=int(m.group(2)), minutes=int(m.group(3)), seconds=int(m.group(4) or 0)))


def parse_dt(value, params, tz_fallbacks):
    """DTSTART/DTEND -> (aware datetime в UTC, all_day) или (None, False)."""
    value = value.strip()
    if params.get("VALUE") == "DATE" or re.fullmatch(r"\d{8}", value):
        try:
            return datetime.strptime(value, "%Y%m%d").replace(tzinfo=UTC), True
        except ValueError:
            return None, False
    m = re.fullmatch(r"(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)", value)
    if not m:
        return None, False
    y, mo, da, h, mi, s, z = m.groups()
    try:
        dt = datetime(int(y), int(mo), int(da), int(h), int(mi), int(s))
    except ValueError:
        return None, False
    if z:
        tz = UTC
    else:
        tz = None
        tzid = params.get("TZID")
        if tzid:
            if ZoneInfo is not None:
                try:
                    tz = ZoneInfo(tzid)
                except Exception:
                    tz = None
            if tz is None:
                tz = tz_fallbacks.get(tzid)
        # «Плавающее» время без TZID Moodle экспортирует редко; считаем UTC.
    dt = dt.replace(tzinfo=tz or UTC)
    return dt.astimezone(UTC), False


def parse_calendar(text):
    """Разбор VCALENDAR -> список событий. Учитывает VTIMEZONE и VALARM."""
    events = []
    tz_fallbacks = {}
    stack = []
    current = None
    current_tzid = None
    for line in unfold(text).split("\n"):
        if not line.strip():
            continue
        prop = parse_property(line)
        if prop is None:
            continue
        name, params, value = prop
        if name == "BEGIN":
            comp = value.strip().upper()
            stack.append(comp)
            if comp == "VEVENT":
                current = []
            continue
        if name == "END":
            comp = value.strip().upper()
            if stack and stack[-1] == comp:
                stack.pop()
            if comp == "VEVENT" and current is not None:
                ev = build_event(current, tz_fallbacks)
                if ev:
                    events.append(ev)
                current = None
            if comp == "VTIMEZONE":
                current_tzid = None
            continue
        if "VTIMEZONE" in stack:
            if name == "TZID":
                current_tzid = value.strip()
            elif name == "TZOFFSETTO" and current_tzid:
                # Предпочитаем STANDARD; DAYLIGHT — только как запасной вариант.
                if "DAYLIGHT" not in stack or current_tzid not in tz_fallbacks:
                    off = parse_utc_offset(value)
                    if off is not None:
                        tz_fallbacks[current_tzid] = off
            continue
        if current is not None and "VEVENT" in stack and "VALARM" not in stack:
            current.append((name, params, value))
    return events


def build_event(props, tz_fallbacks):
    fields = {}
    for name, params, value in props:
        fields.setdefault(name, (params, value))
    if "DTSTART" not in fields:
        return None
    start, all_day = parse_dt(fields["DTSTART"][1], fields["DTSTART"][0], tz_fallbacks)
    if start is None:
        return None
    end = None
    if "DTEND" in fields:
        end, _ = parse_dt(fields["DTEND"][1], fields["DTEND"][0], tz_fallbacks)
    if end is None and "DURATION" in fields:
        dur = parse_duration(fields["DURATION"][1])
        if dur is not None:
            end = start + dur
    if end is None or end < start:
        end = start + timedelta(days=1) if all_day else start

    def text_of(key):
        return unescape_text(fields.get(key, ({}, ""))[1])

    summary = text_of("SUMMARY").strip() or "(без названия)"
    description = strip_html(text_of("DESCRIPTION"))
    location = text_of("LOCATION").strip()
    categories = [c.strip() for c in split_unquoted(text_of("CATEGORIES"), ",") if c.strip()]
    uid = fields.get("UID", ({}, ""))[1].strip()
    if not uid:
        uid = hashlib.sha1((summary + start.isoformat()).encode("utf-8")).hexdigest() + "@lucy"
    url = fields.get("URL", ({}, ""))[1].strip()
    return {
        "uid": uid,
        "summary": summary,
        "description": description,
        "location": location,
        "categories": categories,
        "url": url,
        "start": start,
        "end": end,
        "all_day": all_day,
    }


def classify(summary, categories):
    text = (summary + " " + " ".join(categories)).lower()

    def has(*words):
        return any(w in text for w in words)

    if has("quiz", "exam", "тест", "экзамен", "контрольн", "מבחן", "בוחן"):
        return "quiz"
    if has("due", "deadline", "assign", "submission", "дедлайн", "срок", "задолж", "הגשה", "מטלה"):
        return "deadline"
    if has("lecture", "lesson", "class", "занят", "лекци", "урок", "семинар", "практик", "שיעור", "הרצאה", "תרגול"):
        return "lesson"
    return "event"


def find_link(*texts):
    for t in texts:
        m = re.search(r"https?://[^\s<>\"']+", t or "")
        if m:
            return m.group(0).rstrip(").,;")
    return ""


def event_json(ev):
    return {
        "uid": ev["uid"],
        "title": ev["summary"],
        "course": ev["categories"][0] if ev["categories"] else "",
        "categories": ev["categories"],
        "type": classify(ev["summary"], ev["categories"]),
        "start": iso_z(ev["start"]),
        "end": iso_z(ev["end"]),
        "all_day": ev["all_day"],
        "location": ev["location"],
        "link": find_link(ev["url"], ev["location"], ev["description"]),
        "description": ev["description"][:600],
    }
def esc_text(value):
    return (
        value.replace("\\", "\\\\")
        .replace(";", "\\;")
        .replace(",", "\\,")
        .replace("\r\n", "\n")
        .replace("\n", "\\n")
    )


def fold_line(line):
    """Перенос строк iCal: не длиннее 75 октетов, продолжение с пробела."""
    out, cur, size = [], "", 0
    for ch in line:
        b = len(ch.encode("utf-8"))
        if size + b > 75:
            out.append(cur)
            cur, size = " " + ch, 1 + b
        else:
            cur += ch
            size += b
    out.append(cur)
    return "\r\n".join(out)


def write_calendar(events):
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:" + PRODID,
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "X-WR-CALNAME:" + esc_text(CALNAME),
    ]
    for ev in sorted(events, key=lambda e: e["start"]):
        lines.append("BEGIN:VEVENT")
        lines.append("UID:" + esc_text(ev["uid"]))
        lines.append("DTSTAMP:" + stamp)
        if ev["all_day"]:
            end = ev["end"]
            if end <= ev["start"]:
                end = ev["start"] + timedelta(days=1)
            lines.append("DTSTART;VALUE=DATE:" + ev["start"].strftime("%Y%m%d"))
            lines.append("DTEND;VALUE=DATE:" + end.strftime("%Y%m%d"))
        else:
            lines.append("DTSTART:" + ev["start"].strftime("%Y%m%dT%H%M%SZ"))
            lines.append("DTEND:" + ev["end"].strftime("%Y%m%dT%H%M%SZ"))
        lines.append("SUMMARY:" + esc_text(ev["summary"]))
        if ev["description"]:
            lines.append("DESCRIPTION:" + esc_text(ev["description"]))
        if ev["location"]:
            lines.append("LOCATION:" + esc_text(ev["location"]))
        if ev["categories"]:
            lines.append("CATEGORIES:" + ",".join(esc_text(c) for c in ev["categories"]))
        if ev["url"]:
            lines.append("URL:" + ev["url"])
        lines.append("END:VEVENT")
    lines.append("END:VCALENDAR")
    data = "\r\n".join(fold_line(l) for l in lines) + "\r\n"
    with open(CALENDAR_FILE, "w", encoding="utf-8", newline="") as f:
        f.write(data)


def ensure_calendar_exists():
    if not os.path.exists(CALENDAR_FILE):
        with open(CALENDAR_FILE, "w", encoding="utf-8", newline="") as f:
            f.write(EMPTY_CALENDAR)


def load_previous_summary():
    try:
        with open(SUMMARY_FILE, encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def filter_upcoming_json(events, now):
    """Отсеять прошедшие события из ранее сохранённого summary (ISO-строки)."""
    now_s = iso_z(now)
    horizon_s = iso_z(now + timedelta(days=WINDOW_DAYS))
    out = []
    for e in events:
        try:
            if e.get("end", e.get("start", "")) >= now_s and e.get("start", "") <= horizon_s:
                out.append(e)
        except Exception:
            continue
    return sorted(out, key=lambda e: e.get("start", ""))


def write_summary(result):
    with open(SUMMARY_FILE, "w", encoding="utf-8", newline="\n") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
        f.write("\n")


def main():
    url = os.environ.get("MOODLE_ICS_URL", "").strip()
    now = datetime.now(UTC)
    checked_at = iso_z(now)
    prev = load_previous_summary()
    prev_events = filter_upcoming_json(prev.get("events", []), now)
    result = {
        "status": "not_configured",
        "message": "",
        "checked_at": checked_at,
        "updated_at": prev.get("updated_at"),
        "source_host": prev.get("source_host", ""),
        "event_count": prev.get("event_count", 0),
        "upcoming_count": len(prev_events),
        "window_days": WINDOW_DAYS,
        "events": prev_events,
    }

    if not url:
        result["message"] = (
            "MOODLE_ICS_URL не задана. Укажите ссылку экспорта Moodle в настройках "
            "страницы или в переменных репозитория (Settings → Secrets and variables → Actions)."
        )
        ensure_calendar_exists()
        write_summary(result)
        print("[lucy] not_configured: " + result["message"])
        return 0

    try:
        text = fetch_ics(url)
        if "BEGIN:VCALENDAR" not in text:
            raise ValueError("ответ не похож на iCal-файл (нет BEGIN:VCALENDAR) — проверьте ссылку экспорта")
        events = parse_calendar(text)
        write_calendar(events)
        horizon = now + timedelta(days=WINDOW_DAYS)
        upcoming = sorted(
            (e for e in events if e["end"] >= now and e["start"] <= horizon),
            key=lambda e: e["start"],
        )
        result.update(
            status="ok",
            message="Синхронизировано: %d событий, %d в ближайшие %d дней."
            % (len(events), len(upcoming), WINDOW_DAYS),
            updated_at=checked_at,
            source_host=urllib.parse.urlsplit(url).hostname or "",
            event_count=len(events),
            upcoming_count=len(upcoming),
            events=[event_json(e) for e in upcoming],
        )
        print("[lucy] ok: " + result["message"])
    except Exception as exc:
        result["status"] = "error"
        result["message"] = "Не удалось синхронизировать календарь: %s" % exc
        ensure_calendar_exists()
        print("[lucy] error: " + result["message"])

    write_summary(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())


