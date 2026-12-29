/** A small JSON Schema subset. Arguments are typed from it and checked against it at run time. */
export type Schema =
  | { type: "string"; description?: string; enum?: readonly string[]; minLength?: number; maxLength?: number }
  | { type: "number" | "integer"; description?: string; minimum?: number; maximum?: number }
  | { type: "boolean"; description?: string }
  | { type: "array"; description?: string; items: Schema; maxItems?: number }
  | ObjectSchema;

export interface ObjectSchema {
  type: "object";
  description?: string;
  properties: Readonly<Record<string, Schema>>;
  required: readonly string[];
  /** Always false: a field nobody declared is refused. */
  additionalProperties: false;
}

type Flat<T> = { [K in keyof T]: T[K] };

export type Infer<S> = S extends { type: "string"; enum: readonly (infer E)[] } ? E
  : S extends { type: "string" } ? string
  : S extends { type: "number" | "integer" } ? number
  : S extends { type: "boolean" } ? boolean
  : S extends { type: "array"; items: infer I } ? Infer<I>[]
  : S extends { type: "object"; properties: infer P; required: readonly (infer R)[] }
    ? Flat<{ -readonly [K in keyof P as K extends R ? K : never]: Infer<P[K]> }
      & { -readonly [K in keyof P as K extends R ? never : K]?: Infer<P[K]> }>
  : never;

/** `object({ city: { type: "string" } }, ["city"])` */
export function object<
  const P extends Record<string, Schema>,
  const R extends readonly (keyof P & string)[] = readonly [],
>(properties: P, required?: R) {
  return {
    type: "object" as const,
    properties,
    required: (required ?? []) as R,
    additionalProperties: false as const,
  };
}

/** The first problem, or null. */
export function validate(value: unknown, schema: Schema, at = "arguments"): string | null {
  switch (schema.type) {
    case "string":
      if (typeof value !== "string") return `${at} must be a string`;
      if (schema.enum && !schema.enum.includes(value)) return `${at} must be one of ${schema.enum.join(", ")}`;
      if (value.length < (schema.minLength ?? 0)) return `${at} is too short`;
      if (value.length > (schema.maxLength ?? Infinity)) return `${at} is too long`;
      return null;
    case "number":
    case "integer":
      if (typeof value !== "number" || !Number.isFinite(value)) return `${at} must be a number`;
      if (schema.type === "integer" && !Number.isInteger(value)) return `${at} must be a whole number`;
      if (value < (schema.minimum ?? -Infinity)) return `${at} must be at least ${schema.minimum}`;
      if (value > (schema.maximum ?? Infinity)) return `${at} must be at most ${schema.maximum}`;
      return null;
    case "boolean":
      return typeof value === "boolean" ? null : `${at} must be true or false`;
    case "array":
      if (!Array.isArray(value)) return `${at} must be a list`;
      if (value.length > (schema.maxItems ?? Infinity)) return `${at} has too many items`;
      return first(value.map((item, index) => () => validate(item, schema.items, `${at}[${index}]`)));
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return `${at} must be an object`;
      const missing = schema.required.find((name) => !Object.hasOwn(value, name));
      if (missing) return `${at}.${missing} is required`;
      return first(Object.entries(value).map(([name, item]) => () => {
        const child = Object.hasOwn(schema.properties, name) ? schema.properties[name] : undefined;
        return child ? validate(item, child, `${at}.${name}`) : `${at}.${name} is not a known field`;
      }));
    }
  }
}

function first(checks: (() => string | null)[]): string | null {
  for (const check of checks) {
    const problem = check();
    if (problem) return problem;
  }
  return null;
}
