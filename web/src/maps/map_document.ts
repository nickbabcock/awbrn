import { z } from "zod";

/** The most tiles a board holds: 64 on a side. */
const MAX_TILES = 64 * 64;

export const awbrnMapDocumentSchema = z
  .object({
    map_format: z.literal(1),
    width: z.number().int().positive().max(64),
    height: z.number().int().positive().max(64),
    terrain: z.array(z.number().int().min(1).max(255)).max(MAX_TILES),
    // At most one unit stands on a tile, and the checks below hold each to
    // the board, so a list is never longer than the board is large.
    units: z
      .array(
        z.object({
          position: z.tuple([
            z.number().int().nonnegative().max(63),
            z.number().int().nonnegative().max(63),
          ]),
          unit: z.string().max(32),
          faction: z.string().max(32),
          hp: z.number().int().min(1).max(10),
        }),
      )
      .max(MAX_TILES),
    // Stored maps carry the names they were imported with, which are held to
    // no character rules; these bounds are far above any real one.
    metadata: z.object({
      name: z.string().max(256),
      author: z.string().max(256),
      player_count: z.number().int().nonnegative().max(255),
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

export type AwbrnMapDocument = z.infer<typeof awbrnMapDocumentSchema>;

export const importedMapDocumentSchema = z.object({
  document: awbrnMapDocumentSchema,
  contentHash: z.string().regex(/^[0-9a-f]{64}$/),
  propertySignature: z.string().regex(/^[0-9a-f]{64}$/),
  unitSignature: z.string().regex(/^[0-9a-f]{64}$/),
});

export type ImportedMapDocument = z.infer<typeof importedMapDocumentSchema>;
