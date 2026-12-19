"""Выгрузка открытых расписаний ФМиИ ГрГУ за неделю 14–20 декабря 2026 года."""

import argparse
import csv
import json
import re
import subprocess
import time
from datetime import date, datetime, timedelta
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urlencode, urljoin

BASE = "https://raspisanie.grsu.by/TimeTable/"
START = date(2026, 12, 14)
END = START + timedelta(days=6)
FACULTY = "Факультет математики и информатики"
SOURCES = {
    "UMU": ("ddlFaculty", "ddlCourses", "ddlGroups"),
    "UMUSession": ("lbFac", "lbCourse", "lbGroup"),
}


class Page(HTMLParser):
    """Сохраняем поля формы ASP.NET и строки таблицы без оформления страницы."""

    def __init__(self, path):
        super().__init__()
        self.fields = {}
        self.options = {}
        self.rows = []
        self.select = self.cell = self.row = None
        self.action = ""
        self.text = path.read_text(encoding="utf-8-sig")
        self.feed(self.text)
        self.close()

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        name = attrs.get("name")
        if tag == "form":
            self.action = attrs["action"]
        elif tag == "input" and name:
            self.fields[name] = attrs.get("value", "")
        elif tag == "select":
            self.select = name
            self.options[name] = {}
        elif tag == "option" and self.select:
            self.value = attrs["value"]
            self.options[self.select][self.value] = ""
            if self.select not in self.fields or "selected" in attrs:
                self.fields[self.select] = self.value
        elif tag == "tr":
            self.row = []
        elif tag == "td" and self.row is not None:
            self.cell = [attrs.get("class", "").split(" ")[0], ""]
            self.row.append(self.cell)
        elif tag == "br" and self.cell:
            self.cell[1] += " "

    def handle_data(self, text):
        if self.select and self.options[self.select]:
            self.options[self.select][self.value] += text.strip()
        if self.cell:
            self.cell[1] += text

    def handle_endtag(self, tag):
        if tag == "select":
            self.select = None
        elif tag == "td":
            self.cell = None
        elif tag == "tr" and self.row:
            self.rows.append([(k, " ".join(v.split())) for k, v in self.row])
            self.row = None


def download(args, source, suffix="", previous=None, **changes):
    path = args.cache / f"{source}{suffix}.html"
    if not path.exists():
        if args.offline:
            raise FileNotFoundError(path)
        jar = str(args.cache / (source + ".jar"))
        link = BASE + source + ".aspx"
        command = ["curl", "-fsSL", "--max-time", "40", "--retry", "2", "-b", jar, "-c", jar]
        body = None
        if previous:
            link = urljoin(BASE, previous.action)
            if link not in (BASE + "UMU.aspx", BASE + "ReExams.aspx", BASE + "UMUSession.aspx"):
                raise ValueError(link)
            body = urlencode(previous.fields | changes).encode()
            command += ["-e", link, "--data-binary", "@-"]
        time.sleep(0.5)
        temp = path.with_suffix(".part")
        subprocess.run(command + ["-o", str(temp), link], input=body, check=True)
        if SOURCES[source][0] not in Page(temp).options:
            raise ValueError(f"Форма не найдена в {temp}")
        temp.replace(path)
    return Page(path)


def pages(args, source):
    faculty, course, group = SOURCES[source]
    initial = download(args, source)
    fid = next(k for k, v in initial.options[faculty].items() if v == FACULTY)
    selection = {faculty: fid}
    if source == "UMU":
        selection["ddlWeek"] = next(
            v
            for v, label in initial.options["ddlWeek"].items()
            if label == START.strftime("%d.%m.%Y")
        )
    first = download(args, source, fid, initial, **selection)
    for year in first.options[course]:
        catalog = (
            first if year == "1" else download(args, source, "-c" + year, first, **{course: year})
        )
        if catalog.fields[course] != year or catalog.fields[faculty] != fid:
            raise ValueError(f"Сайт не подтвердил курс {year}")
        if len(catalog.options.get("ddlSO", {})) > 1:
            raise ValueError("Обнаружено несколько сроков обучения")
        for gid, name in catalog.options[group].items():
            page = download(args, source, f"-{year}-{gid}", catalog, **{group: gid})
            expected = selection | {course: year, group: gid}
            if any(page.fields.get(k) != v for k, v in expected.items()):
                raise ValueError(f"Сайт вернул другую выборку для {name}")
            if page.options[group][gid] != name:
                raise ValueError(name)
            yield int(year), gid, name, page


def parse(page, source):
    day = None
    for row in page.rows:
        if row[0][0] == "cell-date":
            stamp = row.pop(0)[1]
            raw = re.search(r"\d\d\.\d\d\.\d{4}", stamp).group()
            day = datetime.strptime(raw, "%d.%m.%Y").date()
        if not row or row[0][0] in ("", "cell-header", "header-date", "cell-empty"):
            continue
        if source == "UMU":
            if not START <= day <= END:
                raise ValueError(day)
            slot, subgroup, title, staff, room = [v for k, v in row]
            start, end = slot.split("-")
        else:
            subgroup, kind, subject, staff, room = [v for k, v in row]
            title = (kind + " " + subject).strip()
            start = re.search(r"\d{1,2}:\d\d", stamp).group().zfill(5)
            end = ""
        yield {
            "date": day.isoformat(),
            "start": start,
            "end": end,
            "subgroup": subgroup,
            "title": title,
            "staff": staff,
            "room": room,
            "source": source,
        }


def teachers(staff):
    # В скобках указано пояснение к замене, а не второй ведущий пары.
    primary = staff.split(" (замена")[0]
    names = re.findall(r"([\w’'-]+ [А-ЯЁІ]\. *[А-ЯЁІ]\.)", primary)
    if len(names) != primary.count(",") + 1:
        raise ValueError(f"Проверьте состав преподавателей: {staff}")
    return sorted(set(names))


def normalize_room(room):
    if ", аудитория " in room:
        building, number = room.split(", аудитория ", 1)
        return f"ауд. {number}, {building.strip()}"
    return room


def collect(args):
    groups = {}
    raw = []
    for source in SOURCES:
        for year, gid, name, page in pages(args, source):
            group = groups.setdefault(gid, {"course": year, "name": name, "sources": []})
            if (year, name) != (group["course"], group["name"]):
                raise ValueError(f"Не совпадают данные группы {gid}")
            group["sources"].append(source)
            rows = list(parse(page, source))
            if not rows and "Отсутствуют данные" not in page.text and "cell-empty" not in page.text:
                raise ValueError(f"Не удалось подтвердить расписание {name}")
            for row in rows:
                raw.append(dict(course=year, group=name, group_id=gid, **row))

    if not groups or any(len(g["sources"]) != 2 for g in groups.values()):
        raise ValueError("Списки групп двух страниц не совпали")
    return groups, raw


def merge(raw):
    events = {}
    for row in raw:
        room = normalize_room(row["room"])
        team = teachers(row["staff"])
        # Одна сдача встречается в обеих таблицах. В недельной версии
        # дополнительно указаны конец пары, пересдача или язык обучения.
        title = re.sub(r" \[.*?\]$", "", row["title"])
        key = (
            row["group_id"],
            row["subgroup"],
            row["date"],
            row["start"],
            title,
            tuple(team),
            room,
        )
        if key in events:
            if row["source"] in events[key]["sources"]:
                raise ValueError(f"Повтор в одной таблице: {key}")
            events[key]["sources"].append(row["source"])
            continue
        event = row.copy()
        event["sources"] = [event.pop("source")]
        event.update(room=room, teachers=team)
        override = re.search(r"\[начало (\d\d:\d\d)\]", event["title"])
        if override:
            event["start"] = override.group(1)
        events[key] = event
    return sorted(events.values(), key=lambda e: (e["date"], e["start"], e["group"]))


def teacher_calendar(events):
    result = {}
    for event in events:
        for name in event["teachers"]:
            entry = {k: event[k] for k in ("date", "start", "end", "title", "room")}
            key = (name, *entry.values())
            lesson = result.setdefault(key, dict(teacher=name, **entry, groups=[], sources=[]))
            audience = event["group"]
            if event["subgroup"]:
                audience += " / " + event["subgroup"]
            lesson["groups"].append(audience)
            lesson["sources"] = sorted(set(lesson["sources"] + event["sources"]))
    return [result[k] for k in sorted(result)]


def save_csv(path, rows):
    with path.open("w", encoding="utf-8-sig", newline="") as out:
        writer = csv.DictWriter(out, fieldnames=list(rows[0]), delimiter=";")
        writer.writeheader()
        for row in rows:
            writer.writerow(
                {k: " | ".join(v) if isinstance(v, list) else v for k, v in row.items()}
            )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache", type=Path, default=Path(".grsu/html"))
    parser.add_argument("--offline", action="store_true")
    parser.add_argument("--out", type=Path, default=Path(".grsu/data"))
    args = parser.parse_args()
    args.cache.mkdir(exist_ok=True, parents=True)
    groups, raw = collect(args)
    events = merge(raw)
    week = [e for e in events if START.isoformat() <= e["date"] <= END.isoformat()]
    session = [e for e in events if "UMUSession" in e["sources"]]
    teaching = teacher_calendar(week)
    args.out.mkdir(exist_ok=True, parents=True)
    for name, rows in (
        ("original", raw),
        ("week", week),
        ("session", session),
        ("teachers", teaching),
        ("teachers-all", teacher_calendar(events)),
    ):
        save_csv(args.out / (name + ".csv"), rows)
    snapshot = {
        "start": START.isoformat(),
        "end": END.isoformat(),
        "groups": groups,
        "events": events,
    }
    (args.out / "schedule.json").write_text(
        json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"Групп {len(groups)}, исходных строк {len(raw)}, событий {len(events)}")
    print(f"Неделя: {len(week)}, из сессии {sum('UMUSession' in e['sources'] for e in week)}")
    print(
        f"Преподавателей за неделю {len({t['teacher'] for t in teaching})}, записей {len(teaching)}"
    )
    print(f"Сессия на все даты: {len(session)}")


if __name__ == "__main__":
    main()
