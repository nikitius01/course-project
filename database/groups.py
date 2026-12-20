"""Справочник дневных групп по выбранным на сайте ГрГУ факультетам и курсам."""

import argparse
import json
from pathlib import Path

from grsu import download


def collect(cache, offline):
    first = argparse.Namespace(cache=cache, offline=offline)
    faculties = download(first, "UMU").options["ddlFaculty"]
    names = set()
    for fid, name in faculties.items():
        folder = cache / fid
        folder.mkdir(exist_ok=True)
        args = argparse.Namespace(cache=folder, offline=offline)
        page = download(args, "UMU")
        faculty = download(args, "UMU", "-f", page, ddlFaculty=fid)
        courses = {}
        for course in faculty.options["ddlCourses"]:
            current = faculty
            if course != faculty.fields["ddlCourses"]:
                current = download(args, "UMU", "-c" + course, faculty, ddlCourses=course)
            if (
                current.fields["ddlFaculty"] != fid
                or current.fields["ddlCourses"] != course
                or current.fields["ddlDepartment"] != "2"
            ):
                raise ValueError(f"Другая выборка на сайте: {name}, курс {course}")
            groups = sorted(current.options["ddlGroups"].values())
            if not groups or names.intersection(groups) or len(set(groups)) != len(groups):
                raise ValueError(f"Нет групп или обнаружен повтор: {name}, курс {course}")
            names.update(groups)
            courses[course] = groups
        yield {"id": fid, "name": name, "courses": courses}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--cache", type=Path, default=Path(".grsu/faculties"))
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    args.cache.mkdir(exist_ok=True, parents=True)
    data = list(collect(args.cache, args.offline))
    print(json.dumps(data, ensure_ascii=False, indent=2))
