export function isBlank(s: string): boolean {
  return !/[^\s\u200B\u2060]/u.test(s);
}

export function trimBlank(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && isBlank(s[start])) start++;
  while (end > start && isBlank(s[end - 1])) end--;
  return s.slice(start, end);
}

export function nameKey(s: string): string {
  return trimBlank(s).toLowerCase();
}
