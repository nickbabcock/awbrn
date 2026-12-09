import { z } from "zod";

/**
 * A page cursor as a request carries it. The server wrote it and reads it
 * back, so anything longer than the few fields it holds is not one.
 */
export const pageCursorSchema = z.string().min(1).max(256);

/** Decode and validate a JSON cursor. */
export function decodeCursor<T>(cursor: string | undefined, schema: z.ZodType<T>): T | null {
  if (!cursor) return null;

  try {
    const result = schema.safeParse(JSON.parse(cursor));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}
