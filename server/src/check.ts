/** Checks for data from outside. Every function throws InvalidInput with a message that is safe to send back. */

export class InvalidInput extends Error {}

export type Fields = Record<string, unknown>;

export function object(value: unknown, what: string): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidInput(`${what} must be a JSON object`);
  }
  return value as Fields;
}

/** null and a missing field mean the same: not known. */
export function text(from: Fields, key: string, maxLength: number): string | null {
  const v = from[key] ?? null;
  if (v === null) return null;
  if (typeof v !== 'string' || v.length > maxLength) {
    throw new InvalidInput(`${key} must be text of at most ${maxLength} characters`);
  }
  return v;
}

export function flag(from: Fields, key: string): boolean | null {
  const v = from[key] ?? null;
  if (v !== null && typeof v !== 'boolean') throw new InvalidInput(`${key} must be true or false`);
  return v;
}

export function number(from: Fields, key: string, min: number, max: number): number | null {
  const v = from[key] ?? null;
  if (v === null) return null;
  if (typeof v !== 'number' || !(v >= min && v <= max)) {
    throw new InvalidInput(`${key} must be a number from ${min} to ${max}`);
  }
  return v;
}

export function isWhole(v: unknown, min: number, max: number): v is number {
  return Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
}

export function whole(from: Fields, key: string, min: number, max: number): number | null {
  const v = from[key] ?? null;
  if (v === null) return null;
  if (!isWhole(v, min, max)) throw new InvalidInput(`${key} must be a whole number from ${min} to ${max}`);
  return v;
}
