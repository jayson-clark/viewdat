/** `obj[key]` for a key that comes from a server: undefined for what every object inherits (`constructor`, `toString`). */
export function own<T>(obj: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return obj && Object.hasOwn(obj, key) ? obj[key] : undefined;
}
