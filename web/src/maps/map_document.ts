import { z } from "zod";

/**
 * Bounds on a document a request carries. A document read back from storage
 * (a revision, a match's setup, a replay) is held to none of them: it was
 * accepted when it was written, and refusing it now would leave a match that
 * cannot be rebuilt rather than a request that is turned away.
 */
interface DocumentBounds {
  /** The longest unit or army code. */
  code: number;
  /** The longest name or author. */
  text: number;
  /** The most units, which is the most tiles a board holds. */
  units: number;
  /** The most seats a board can name. */
  players: number;
}

function documentSchema(bounds: DocumentBounds | null) {
  const string = (max: number) => (bounds ? z.string().max(max) : z.string());
  return z
    .object({
      map_format: z.literal(1),
      width: z.number().int().positive().max(64),
      height: z.number().int().positive().max(64),
      terrain: z.array(z.number().int().min(1).max(255)),
      units: z
        .array(
          z.object({
            position: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
            unit: string(bounds?.code ?? 0),
            faction: string(bounds?.code ?? 0),
            hp: z.number().int().min(1).max(10),
          }),
        )
        .max(bounds?.units ?? Number.POSITIVE_INFINITY),
      metadata: z.object({
        name: string(bounds?.text ?? 0),
        author: string(bounds?.text ?? 0),
        player_count: z
          .number()
          .int()
          .nonnegative()
          .max(bounds?.players ?? Number.POSITIVE_INFINITY),
      }),
    })
    .superRefine((document, context) => {
      if (document.terrain.length !== document.width * document.height) {
        context.addIssue({ code: "custom", message: "terrain dimensions do not match" });
      }
      for (const unit of document.units) {
        if (unit.position[0] >= document.width || unit.position[1] >= document.height) {
          context.addIssue({ code: "custom", message: "predeployed unit is outside the map" });
        }
      }
    });
}

/** Every map the site reads: an imported one, a revision, a match's setup. */
export const awbrnMapDocumentSchema = documentSchema(null);

/**
 * A map a request sends to be saved. The board checks above already hold the
 * terrain and every unit's position to 64x64.
 */
export const requestMapDocumentSchema = documentSchema({
  code: 32,
  text: 256,
  units: 64 * 64,
  players: 255,
});

export type AwbrnMapDocument = z.infer<typeof awbrnMapDocumentSchema>;

export const importedMapDocumentSchema = z.object({
  document: awbrnMapDocumentSchema,
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  propertySignature: z.string().regex(/^[0-9a-f]{64}$/),
  unitSignature: z.string().regex(/^[0-9a-f]{64}$/),
});

export type ImportedMapDocument = z.infer<typeof importedMapDocumentSchema>;
