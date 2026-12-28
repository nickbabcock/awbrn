import { uiAtlasSpriteStyle } from "#/components/game_sprites.ts";
import { HStack } from "#styled/jsx";

const STAR = uiAtlasSpriteStyle("TerrainStar.png");

/** The game's defense stars; none at zero. */
export function DefenseStars({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <HStack gap="0.5" as="span" aria-label={`${count} defense`}>
      {Array.from({ length: count }, (_, index) => (
        <span aria-hidden="true" key={index} style={STAR ?? undefined} />
      ))}
    </HStack>
  );
}
