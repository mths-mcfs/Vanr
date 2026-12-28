import { z } from "zod";

export function parseLine<T extends z.ZodType>(schema: T, raw: string): z.output<T> | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const maybe = {
  string: z.string().optional().catch(undefined),
  text: z.string().catch(""),
  number: z.number().catch(0),
  boolean: z.boolean().optional().catch(undefined),
};
