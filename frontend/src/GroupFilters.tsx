import { Select, type Row, useLook } from './ui';

export type GroupSelection = { facultyId?: string; course?: string };

export function groupsFor(groups: Row[], { facultyId, course }: GroupSelection) {
  return groups.filter(
    (g) => (!facultyId || g.facultyId === facultyId) && (!course || String(g.course) === course),
  );
}

export function GroupFilters({
  value,
  change,
  fixed = false,
}: {
  value: GroupSelection;
  change: (selection: Required<GroupSelection>) => void;
  fixed?: boolean;
}) {
  const { faculties, groups } = useLook();
  const { facultyId = '', course = '' } = value;
  const options = faculties.filter((f) => groups.some((g) => g.facultyId === f.id));
  const courses = Array.from(
    new Set(groupsFor(groups, { facultyId }).map((g) => g.course as number)),
  )
    .sort((a, b) => a - b)
    .map((n) => ({ id: String(n), label: n + ' курс' }));

  return (
    <>
      <Select
        title="Факультет"
        className="faculty-select"
        items={options}
        value={facultyId}
        blank="Все факультеты"
        disabled={fixed}
        onChange={(e) => change({ facultyId: e.target.value, course: '' })}
      />
      <Select
        title="Курс"
        items={courses}
        value={course}
        blank="Все курсы"
        disabled={fixed}
        onChange={(e) => change({ facultyId, course: e.target.value })}
      />
    </>
  );
}
