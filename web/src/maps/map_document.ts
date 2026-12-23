import { z } from "zod";

const MAX_SIDE = 64;

const MAX_CODE_LENGTH = 32;

/** Looser than `MAP_NAME_MAX`: a save sends the name it goes by beside the document. */
const MAX_TEXT_LENGTH = 256;

/**
 * Stored maps are read back with this schema too, so whatever writes a name or
 * an author fits it to these limits first, or its map could not be opened.
 */
export const awbrnMapDocumentSchema = z
  .object({
    map_format: z.literal(1),
    width: z.number().int().positive().max(MAX_SIDE),
    height: z.number().int().positive().max(MAX_SIDE),
    terrain: z.array(z.number().int().min(1).max(255)),
    units: z
      .array(
        z.object({
          position: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
          unit: z.string().max(MAX_CODE_LENGTH),
          faction: z.string().max(MAX_CODE_LENGTH),
          hp: z.number().int().min(1).max(10),
        }),
      )
      .max(MAX_SIDE * MAX_SIDE),
    metadata: z.object({
      name: z.string().max(MAX_TEXT_LENGTH),
      author: z.string().max(MAX_TEXT_LENGTH),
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
