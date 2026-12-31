/** Limits how many requests one caller can make. Returns a function that says whether this caller may go on. */
export function requestLimit(perMinute: number, now: () => number): (caller: string) => boolean {
  let minute = 0;
  const counts = new Map<string, number>();
  return (caller) => {
    const current = Math.floor(now() / 60_000);
    if (current !== minute) {
      minute = current;
      counts.clear();
    }
    const count = (counts.get(caller) ?? 0) + 1;
    counts.set(caller, count);
    return count <= perMinute;
  };
}
