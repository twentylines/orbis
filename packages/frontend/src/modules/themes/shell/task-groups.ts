import { useLayoutEffect, useState, type RefObject } from 'react';

/** Which programs stand together, the ones with the most windows first. */
export function groupTasks<T extends { program: string }>(tasks: readonly T[], level: number): (T | T[])[] {
  const members = new Map<string, T[]>();
  for (const task of tasks) members.set(task.program, [...(members.get(task.program) ?? []), task]);
  const together = new Set(
    [...members]
      .filter(([, list]) => list.length > 1)
      .sort(([, left], [, right]) => right.length - left.length)
      .slice(0, level)
      .map(([program]) => program),
  );
  return tasks.flatMap((task): (T | T[])[] => {
    if (!together.has(task.program)) return [task];
    const list = members.get(task.program) ?? [];
    return list[0] === task ? [list] : [];
  });
}

const outside = (row: Element) => {
  const box = row.getBoundingClientRect();
  return [...row.querySelectorAll('[part~="taskbar.task"]')].some((button) => {
    const { left, right, bottom } = button.getBoundingClientRect();
    return right > box.right + 1 || left < box.left - 1 || bottom > box.bottom + 1;
  });
};

/** One program after the other goes together until every button fits. Fewer windows or more room begin again without groups. */
export function useTaskGroups<T extends { id: string; program: string }>(
  tasks: readonly T[],
  width: number,
  shell: RefObject<HTMLElement | null>,
  enabled: boolean,
) {
  const key = `${width} ${tasks.map(({ id }) => id).join(' ')}`;
  const [state, setState] = useState({ key, level: 0 });
  const level = enabled && state.key === key ? state.level : 0;
  const shown = groupTasks(tasks, level);
  const more = groupTasks(tasks, level + 1).length < shown.length;
  useLayoutEffect(() => {
    if (!enabled || !more) return;
    const row = shell.current?.querySelector('[part~="taskbar.tasks"]');
    if (row && outside(row)) setState({ key, level: level + 1 });
  }, [enabled, more, key, level, shell]);
  return shown;
}
