/**
 * How deeply a message from a page may nest its objects and arrays.
 *
 * The deepest order the engine takes is a few levels: a move's path holds
 * positions, and its action names a target. The bound is far above that and
 * far below what the engine can read. Its decoder keeps a field it does not
 * know by reading the whole of it, recursively, so a message nested a few
 * thousand deep runs it out of stack and traps it.
 */
export const MAX_MESSAGE_DEPTH = 32;

/**
 * Whether `value` nests objects or arrays more than `limit` deep. A value
 * that is neither is no levels deep, and `{}` or `[]` is one.
 *
 * It walks with a stack of its own, so a message nested past what any
 * recursion could follow is measured like any other.
 */
export function nestsDeeperThan(value: unknown, limit: number): boolean {
  const pending: [unknown, number][] = [[value, 0]];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [current, depth] = next;
    if (typeof current !== "object" || current === null) {
      continue;
    }
    if (depth >= limit) {
      return true;
    }
    for (const child of Object.values(current)) {
      pending.push([child, depth + 1]);
    }
  }
  return false;
}
