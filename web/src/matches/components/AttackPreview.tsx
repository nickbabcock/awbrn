import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { colorVars, radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useGameStore } from "#/engine/store.ts";
import { AttackEngagement, Attacker } from "#/matches/components/AttackEngagement.tsx";
import { TILE_PX } from "#/matches/components/BoardControls.tsx";
import {
  BoardAnchoredPanel,
  boardMenuStyles,
  type BoardTileBox,
} from "#/matches/components/BoardMenu.tsx";
import { boardMenuLayout } from "#/matches/components/boardMenuLayout.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import type { AttackPreviewChanged } from "#/wasm/awbrn_wasm.js";

/**
 * What the shot under the crosshair would cost, while the crosshair is on it.
 *
 * It is the destination menu's own block, in the destination menu's own frame,
 * one step earlier in the decision. Aiming is where a player chooses between
 * targets, and a forecast that arrives only after the unit has been committed
 * to a firing tile arrives after the choice it was meant to inform.
 *
 * The frame is the menu's rather than the terrain readout's for two reasons.
 * The numbers belong beside the tile they are about, not in a corner the eye
 * has to leave the target to read; and the panel that appears while aiming is
 * then the same object as the panel that appears on committing, so the second
 * one reads as the first one answering rather than as a new thing.
 *
 * It commits nothing and it takes nothing: no keyboard, no press, and no
 * pointer. The press that fires the shot goes through it to the board.
 */
export function AttackPreview({ surfaceRef }: { surfaceRef: RefObject<HTMLElement | null> }) {
  const preview = useGameStore((state) => state.attackPreview);
  const anchor = useAimAnchor(surfaceRef, preview);
  const target = useTargetTile(surfaceRef, preview);
  const isTouchAim = useIsTouchAim(preview);
  if (preview === null || preview.forecast === undefined) {
    return null;
  }

  return (
    <BoardAnchoredPanel
      anchor={anchor}
      target={target}
      inlineSize={boardMenuLayout.actionForecastFitInlineSize}
      maxInlineSize={boardMenuLayout.actionForecastMaxInlineSize}
      minInlineSize={boardMenuLayout.actionForecastInlineSize}
      xstyle={styles.panel}
    >
      <VStack gap={0} xstyle={boardMenuStyles.body}>
        <HStack
          align="center"
          gap={3}
          justify="between"
          paddingInline={2}
          xstyle={[boardMenuStyles.header, styles.header]}
        >
          {/* Who is firing, said the way the menu says it. The exchange below
              is read from this unit's seat, and the tile the panel stands
              beside is the target's. */}
          {preview.attacker === undefined ? (
            <Text type="label" xstyle={styles.heading}>
              Attack
            </Text>
          ) : (
            <Attacker badge={preview.attacker} spriteScale={1} />
          )}
        </HStack>
        <HStack as="span" xstyle={styles.engagement}>
          <AttackEngagement forecast={preview.forecast} spriteScale={2} />
        </HStack>
        {isTouchAim ? <TapAgain /> : null}
      </VStack>
    </BoardAnchoredPanel>
  );
}

/**
 * The forecast while aiming, docked in the table's column beside the board
 * (desktop), so it never stands over the tile being aimed at.
 */
export function DockedAttackPreview() {
  const preview = useGameStore((state) => state.attackPreview);
  const hasOrders = useGameStore((state) => state.unitActions !== null);
  const isTouchAim = useIsTouchAim(preview);
  if (preview === null || preview.forecast === undefined || hasOrders) return null;

  return (
    <section aria-label="Forecast" {...stylex.props(styles.docked)}>
      <HStack align="center" gap={3} justify="between" xstyle={boardMenuStyles.header}>
        {preview.attacker === undefined ? (
          <Text type="label">Attack</Text>
        ) : (
          <Attacker badge={preview.attacker} spriteScale={1} />
        )}
      </HStack>
      <HStack as="span" xstyle={[styles.engagement, styles.dockedEngagement]}>
        <AttackEngagement forecast={preview.forecast} spriteScale={2} />
      </HStack>
      {isTouchAim ? <TapAgain isDocked /> : null}
    </section>
  );
}

/**
 * How a finger fires: a cursor fires with the press that aims, and a key
 * with Enter, but a finger's first tap only aims, and nothing else on the
 * screen says a second one fires. Said in words to a screen reader too, by
 * the board's announcer.
 */
function TapAgain({ isDocked = false }: { isDocked?: boolean }) {
  return (
    <Text
      color="inherit"
      type="inherit"
      xstyle={[styles.tapAgain, isDocked && styles.tapAgainDocked]}
    >
      Tap again to fire.
    </Text>
  );
}

/**
 * Whether the aim being shown was taken by a finger: the last press before
 * it was a touch, and no key has been pressed since. A pen is read by the
 * engine as a mouse is, and its press on a target opens the orders.
 */
function useIsTouchAim(preview: AttackPreviewChanged | null): boolean {
  const byRef = useRef<"touch" | "other">("other");
  const [isTouch, setIsTouch] = useState(false);
  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      byRef.current = event.pointerType === "touch" ? "touch" : "other";
    };
    const onKey = () => (byRef.current = "other");
    window.addEventListener("pointerdown", onPointer, { capture: true, passive: true });
    window.addEventListener("keydown", onKey, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", onPointer, { capture: true });
      window.removeEventListener("keydown", onKey, { capture: true });
    };
  }, []);
  // Before paint, as the panel's anchor is: the hint lands with the aim.
  useLayoutEffect(() => {
    setIsTouch(preview?.forecast !== undefined && byRef.current === "touch");
  }, [preview]);
  return isTouch;
}

/**
 * Where the panel stands without a target tile: beside the pointer that took
 * the aim.
 *
 * The pointer is remembered without a render, and read only when the engine
 * reports a different exchange. A panel that chased the cursor across a tile it
 * is already reporting on would be a moving target for the eye that came to
 * read it, and the aim only changes when the tile under the pointer does.
 */
function useAimAnchor(
  surfaceRef: RefObject<HTMLElement | null>,
  preview: AttackPreviewChanged | null,
) {
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;

    // Where on the screen, not yet where on the surface: measuring the surface
    // here would lay the page out on every move of a drag.
    const remember = (event: PointerEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY };
    };

    // A finger has no hover: the tap that takes the aim is the only thing that
    // says where it was taken.
    surface.addEventListener("pointermove", remember, { passive: true });
    surface.addEventListener("pointerdown", remember, { passive: true });
    return () => {
      surface.removeEventListener("pointermove", remember);
      surface.removeEventListener("pointerdown", remember);
    };
  }, [surfaceRef]);

  // Before paint: the panel appears in the same frame as the aim it reports on,
  // and a frame spent at the old anchor is a frame of the panel in the wrong
  // place.
  useLayoutEffect(() => {
    const pointer = pointerRef.current;
    const surface = surfaceRef.current;
    if (pointer === null || surface === null) {
      setAnchor(null);
      return;
    }
    const bounds = surface.getBoundingClientRect();
    const x = pointer.x - bounds.left;
    const y = pointer.y - bounds.top;
    setAnchor((last) => (last !== null && last.x === x && last.y === y ? last : { x, y }));
  }, [preview, surfaceRef]);

  return anchor;
}

/**
 * The tile being aimed at, in surface pixels, as the forecast names it. The
 * panel stands a tile clear of it, so the target and what stands around it
 * stay in view. It is not the readout's tile: a finger panning the board
 * moves that, and leaves the aim where it was.
 */
function useTargetTile(
  surfaceRef: RefObject<HTMLElement | null>,
  preview: AttackPreviewChanged | null,
): BoardTileBox | null {
  const isAiming = preview?.forecast !== undefined;
  const tile = isAiming ? (preview?.targetTile ?? null) : null;
  // Read only while aiming: the view changes on every frame of a drag, and
  // with no aim there is no panel to move.
  const bv = useGameStore((state) => (isAiming ? state.boardView : null));
  const [canvasAt, setCanvasAt] = useState<{ x: number; y: number } | null>(null);

  // Where the canvas starts in the surface: the planner's board is boxed
  // inside its surface, a phone's fills it.
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    const canvas = surface?.querySelector("canvas");
    if (!isAiming || !surface || !canvas) return;
    const outer = surface.getBoundingClientRect();
    const inner = canvas.getBoundingClientRect();
    const next = { x: inner.left - outer.left, y: inner.top - outer.top };
    setCanvasAt((previous) =>
      previous && previous.x === next.x && previous.y === next.y ? previous : next,
    );
  }, [bv, isAiming, surfaceRef]);

  if (!isAiming || tile === null || bv === null || canvasAt === null) return null;
  const size = TILE_PX * bv.scale;
  return {
    left: canvasAt.x + (tile.x - bv.view.x) * size,
    top: canvasAt.y + (tile.y - bv.view.y) * size,
    size,
  };
}

const styles = stylex.create({
  docked: {
    display: "flex",
    flexDirection: "column",
    flexShrink: 0,
    inlineSize: "100%",
    maxInlineSize: "296px",
    overflow: "hidden",
    borderRadius: radiusVars["--radius-container"],
    backgroundColor: awbrnVars.sheet,
    boxShadow: awbrnVars.shadowSheet,
    color: colorVars["--color-text-primary"],
  },
  dockedEngagement: {
    paddingBlock: spacingVars["--spacing-3"],
    paddingInline: awbrnVars.spacing3_5,
  },
  // The panel reports; it is not a surface. Every press on it is a press on the
  // board underneath, which is where the shot it is describing is fired from.
  panel: {
    pointerEvents: "none",
  },
  // The menu's own head, carrying the unit rather than the word "Orders". The
  // strip is the menu's so that the two panels are plainly the same object.
  header: {
    paddingBlock: spacingVars["--spacing-1"],
  },
  heading: {
    color: colorVars["--color-text-secondary"],
  },
  // The engagement sits where an order would, with the air that an order of two
  // lines is given.
  engagement: {
    display: "flex",
    paddingBlock: spacingVars["--spacing-2"],
    paddingInline: spacingVars["--spacing-2"],
  },
  // The way to fire, under what firing would cost, receding as the figures'
  // labels do.
  tapAgain: {
    display: "block",
    paddingInline: spacingVars["--spacing-2"],
    paddingBlockEnd: spacingVars["--spacing-2"],
    color: colorVars["--color-text-secondary"],
    fontSize: awbrnVars.text13,
    fontWeight: 600,
  },
  tapAgainDocked: {
    paddingInline: awbrnVars.spacing3_5,
    paddingBlockEnd: spacingVars["--spacing-3"],
  },
});
