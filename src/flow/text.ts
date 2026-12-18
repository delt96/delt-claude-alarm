export function isBlank(s: string): boolean {
  return !/[^\s\u200B\u2060]/u.test(s);
}
