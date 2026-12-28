import type { ReactNode } from "react";
import { getCoPortrait } from "#/components/co_portraits.ts";
import { CoArt } from "#/components/CoArt.tsx";
import { getCoFullArt } from "#/components/co_full_art.ts";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { getFactionByCode } from "#/factions.ts";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import { fitHeadline, frontMapScale, frontShape } from "#/play/front_shape.ts";
import { PlayerLink } from "#/players/components/PlayerLink.tsx";
import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";

/** Who stands on one side of a front. A side nobody is known on has neither. */
export interface FrontArmy {
  coKey: string | null;
  factionCode: string | null;
  /** Who plays it, over their ground, and their profile. */
  name?: string;
  userId?: string | null;
  /** Its commander is still being read or picked: nothing stands in for them. */
  isAwaited?: boolean;
  /** Under the name: the rest of a crowded table. */
  under?: ReactNode;
}

/** How far each row of ground reaches, in tiles, at each width. */
const REACH = {
  near: {
    desk: [15, 15, 14, 11, 9, 10, 11, 9, 11, 10, 9, 8, 9, 8],
    tablet: [9, 9, 8, 7, 6, 7, 7, 6, 7, 6, 6, 5],
    phone: [20, 20, 3, 4, 3, 4, 4, 3],
    sideways: [9, 9, 6, 5, 5],
  },
  far: {
    desk: [7, 7, 7, 7, 6, 5, 7, 6, 5, 6, 7, 5, 6, 7],
    tablet: [5, 5, 5, 5, 4, 3, 5, 4, 3, 4, 5, 3],
    phone: [0, 0, 4, 4, 3, 3, 4, 3],
    sideways: [4, 4, 3, 3, 3],
  },
} as const;

/**
 * The map between two armies and their commanders, with what to do next at its foot. Pointing
 * at the key there moves the near front up.
 */
export function FrontLine({
  call,
  far,
  isCallFitted = false,
  isCallHiddenOnPhone = false,
  isShort = false,
  isTall = false,
  map,
  near,
  over,
  title,
}: {
  call?: ReactNode;
  far?: FrontArmy;
  /** Only keys: the plate is as wide as they are. */
  isCallFitted?: boolean;
  /** A phone keeps these keys under the thumb instead. */
  isCallHiddenOnPhone?: boolean;
  /** Half the height, over a page with work of its own. */
  isShort?: boolean;
  /** Room for a form on a desktop, whose errors grow it up toward the title. */
  isTall?: boolean;
  map: Pick<MapCatalogEntry, "height" | "screenshot" | "width"> | null;
  near: FrontArmy;
  /** Under the title, on the near army's ground. */
  over?: ReactNode;
  title: string;
}) {
  return (
    <div className={css(styles.stage)}>
      <div className={css(styles.field, isShort && styles.fieldShort, isTall && styles.fieldTall)}>
        {map ? <FrontMap map={map} /> : null}
        {far ? <Ground army={far} side="far" /> : null}
        <Ground army={near} side="near" />
        {far ? <Commander army={far} isShort={isShort} side="far" /> : null}
        <Commander army={near} isShort={isShort} side="near" />
        <div className={css(styles.say, styles.ink)} data-army={near.factionCode ?? undefined}>
          <h1
            tabIndex={-1}
            className={css(styles.title, styles.titleSize)}
            style={{
              "--desk": fitHeadline(title, 640, isShort ? 64 : 92, 24),
              "--tablet": fitHeadline(title, 395, 56),
              "--phone": fitHeadline(title, 352, 50),
            }}
          >
            {title}
          </h1>
          <VisuallyHidden>{armyWords(near).replace(/^, /, "")}</VisuallyHidden>
          {over}
        </div>
        {far?.name ? (
          <div className={css(styles.sayFar, styles.ink)} data-army={far.factionCode ?? undefined}>
            <span className={css(styles.foe)}>
              {far.factionCode ? (
                <FactionLogo factionCode={far.factionCode} isLabelHidden size={14} />
              ) : null}
              <b
                className={css(styles.foeName, styles.foeSize)}
                style={{
                  "--desk": fitHeadline(far.name, 235, 42),
                  "--phone": fitHeadline(far.name, 128, 26),
                }}
              >
                {far.userId ? (
                  <PlayerLink userId={far.userId}>
                    <span className={css(styles.foeLink)}>{far.name}</span>
                  </PlayerLink>
                ) : (
                  far.name
                )}
              </b>
              <VisuallyHidden>{armyWords(far)}</VisuallyHidden>
            </span>
            {far.under}
          </div>
        ) : null}
      </div>
      {call ? (
        <div
          className={css(
            styles.call,
            isCallFitted && styles.callFitted,
            isCallHiddenOnPhone && styles.notPhone,
          )}
        >
          {call}
        </div>
      ) : null}
    </div>
  );
}

/** The commander and army a picture shows, in words. */
export function armyWords({ coKey, factionCode }: FrontArmy): string {
  const parts = [
    coKey ? getCoPortrait(coKey)?.displayName : null,
    factionCode ? getFactionByCode(factionCode)?.displayName : null,
  ].filter(Boolean);
  return parts.length > 0 ? `, ${parts.join(", ")}` : "";
}

function FrontMap({ map }: { map: Pick<MapCatalogEntry, "height" | "screenshot" | "width"> }) {
  const scale = frontMapScale(map.width, map.height);
  const picture = mapScreenshotSize("full", map.width, map.height);
  return (
    <img
      alt=""
      draggable={false}
      fetchPriority="high"
      height={picture.height * scale}
      src={map.screenshot.full}
      width={picture.width * scale}
      className={css(styles.map, styles.mapAt)}
      style={{
        "--half-width": (picture.width * scale) / 2,
        "--middle": (picture.height + 16) * (scale / 2),
      }}
    />
  );
}

function Ground({ army, side }: { army: FrontArmy; side: "near" | "far" }) {
  const code = army.factionCode;
  const { desk, tablet, phone, sideways } = REACH[side];
  const shape = (inset: number) => ({
    "--desk": frontShape(desk, side, { inset }),
    "--tablet": frontShape(tablet, side, { inset }),
    "--phone": frontShape(phone, side, { inset }),
    "--sideways": frontShape(sideways, side, { inset }),
  });
  return (
    <span aria-hidden="true" className={css(styles.ground, side === "near" && styles.lean)}>
      <span
        data-army={code ?? undefined}
        className={css({ display: "flex", flexDirection: "column" }, styles.layer, {
          backgroundColor: { base: "army.dark", _noArmy: "ink.300" },
        })}
        style={shape(0)}
      />
      <span
        data-army={code ?? undefined}
        className={css({ display: "flex", flexDirection: "column" }, styles.layer, {
          backgroundColor: { base: "army.accent", _noArmy: "ink.200" },
        })}
        style={shape(1)}
      />
    </span>
  );
}

/** The commander at 2x, cut off by the foot of the map, or a question mark for one not known. */
function Commander({
  army,
  isShort,
  side,
}: {
  army: FrontArmy;
  isShort: boolean;
  side: "near" | "far";
}) {
  return (
    <span
      aria-hidden="true"
      className={css(
        styles.stand,
        side === "near" ? styles.standNear : styles.standFar,
        isShort && (side === "near" ? styles.standNearShort : styles.standFarShort),
        styles.ink,
      )}
      data-army={army.factionCode ?? undefined}
    >
      {getCoFullArt(army.coKey) ? (
        <CoArt
          coKey={army.coKey}
          facing={side === "near" ? "right" : "left"}
          x="0px"
          // Von Bolt's chair reaches over his head, and would stand in the title.
          y={isShort && army.coKey === "von-bolt" ? 48 : 0}
        />
      ) : army.isAwaited ? null : (
        <b className={css(styles.unknown)}>?</b>
      )}
    </span>
  );
}

const styles = {
  stage: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "0",
    position: "relative",
    "--spare": { base: "max(0px, calc((100vw - 1440px) / 2))", _belowRail: "0px" },
    backgroundColor: "ink.900",
  }),
  field: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "0",
    position: "relative",
    overflow: "hidden",
    blockSize: {
      base: "536px",
      _upright: "384px",
      // Short of the tab bar by the height of a key.
      _sidewaysNarrow: "180px",
      _sidewaysWide: "200px",
    },
    backgroundColor: "ink.800",
  }),
  fieldTall: css.raw({ minBlockSize: { _wideFront: "640px" } }),
  fieldShort: css.raw({
    blockSize: {
      base: "336px",
      _upright: "336px",
      _sidewaysNarrow: "200px",
      _sidewaysWide: "200px",
    },
  }),
  map: css.raw({
    position: "absolute",
    maxInlineSize: "none",
    imageRendering: "pixelated",
    userSelect: "none",
  }),
  mapAt: css.raw({
    left: {
      base: "[calc(round(50%, 1px) + 65px - var(--half-width) * 1px)]",
      _belowRail: "[calc(round(50%, 1px) - var(--half-width) * 1px)]",
    },
    top: "[calc(round(46%, 1px) - var(--middle) * 1px)]",
  }),
  ground: css.raw({ display: "flex", flexDirection: "column", position: "absolute", inset: "0" }),
  // The near army leans in when its key is pointed at.
  lean: css.raw({
    transform: { _goPointed: "translateX(48px)" },
    transitionProperty: "transform",
    transitionDuration: { base: "160ms", _reducedMotion: "0s" },
    transitionTimingFunction: "[steps(3, jump-start)]",
  }),
  layer: css.raw({
    position: "absolute",
    inset: "0",
    clipPath: {
      base: "var(--desk)",
      _tablet: "var(--tablet)",
      _upright: "var(--phone)",
      _sidewaysNarrow: "var(--sideways)",
    },
  }),
  ink: css.raw({ color: { base: "army.on", _noArmy: "ink.900" } }),
  stand: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    inlineSize: "0",
    blockSize: "0",
  }),
  standNear: css.raw({
    left: {
      base: "calc(var(--spare) + 200px)",
      _tablet: "150px",
      _upright: "86px",
      _sidewaysNarrow: "120px",
    },
    top: { base: "212px", _upright: "126px", _sideways: "84px" },
  }),
  standFar: css.raw({
    left: {
      base: "calc(100% - var(--spare) - 168px)",
      _tablet: "calc(100% - 116px)",
      _upright: "calc(100% - 80px)",
      _sidewaysNarrow: "calc(100% - 96px)",
    },
    top: { base: "150px", _upright: "196px", _sideways: "74px" },
  }),
  // Clear of the title.
  standNearShort: css.raw({ top: { base: "128px", _upright: "120px", _sideways: "106px" } }),
  standFarShort: css.raw({ top: { base: "110px", _upright: "172px", _sideways: "74px" } }),
  unknown: css.raw({
    position: "absolute",
    transform: "translate(-50%, -4%)",
    fontSize: { base: "[240px]", _upright: "[150px]" },
    fontStretch: "125%",
    fontWeight: "900",
    lineHeight: "1",
  }),
  say: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "0",
    position: "absolute",
    insetInlineStart: { base: "calc(var(--spare) + 26px)", _upright: "16px" },
    insetBlockStart: { base: "24px", _upright: "14px" },
    alignItems: "flex-start",
  }),
  title: css.raw({
    color: "inherit",
    letterSpacing: "-0.035em",
    lineHeight: "1",
    outlineColor: "currentColor",
    // One line where it fits. A lobby may be named in 80 letters, which wrap.
    maxInlineSize: {
      base: "660px",
      _tablet: "410px",
      _upright: "calc(100vw - 20px)",
      _sidewaysNarrow: "410px",
    },
    overflowWrap: "anywhere",
  }),
  titleSize: css.raw({
    fontSize: {
      base: "[calc(var(--desk) * 1px)]",
      _tablet: "[calc(var(--tablet) * 1px)]",
      // Sized for a phone 390px wide, and smaller on a narrower one.
      _upright: "[clamp(16px, calc(var(--phone) / 3.9 * 1vw), calc(var(--phone) * 1px))]",
      _sidewaysNarrow: "[calc(var(--tablet) * 1px)]",
    },
  }),
  sayFar: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    insetInlineEnd: { base: "calc(var(--spare) + 26px)", _upright: "14px" },
    insetBlockStart: { base: "26px", _upright: "108px" },
    alignItems: "flex-end",
    gap: "2",
    maxInlineSize: { base: "300px", _tablet: "220px", _upright: "176px", _sidewaysNarrow: "176px" },
  }),
  foe: css.raw({ display: "flex", alignItems: "center", gap: "2", maxInlineSize: "100%" }),
  foeName: css.raw({
    minInlineSize: "0",
    overflow: "hidden",
    fontStretch: "125%",
    fontWeight: "900",
    letterSpacing: "-0.025em",
    lineHeight: "1.15",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  foeLink: css.raw({ display: "block", overflow: "hidden", textOverflow: "ellipsis" }),
  foeSize: css.raw({
    fontSize: { base: "[calc(var(--desk) * 1px)]", _belowRail: "[calc(var(--phone) * 1px)]" },
  }),
  notPhone: css.raw({ display: { base: "flex", _phone: "none" } }),
  call: css.raw({
    display: "flex",
    flexDirection: "column",
    position: { base: "absolute", _noFrontPlate: "relative" },
    insetInlineStart: { base: "calc(var(--spare) + 420px)", _noFrontPlate: "0" },
    insetInlineEnd: { base: "calc(var(--spare) + 344px)", _noFrontPlate: "0" },
    insetBlockEnd: { base: "28px", _noFrontPlate: "0" },
    boxSizing: "border-box",
    padding: { base: "[18px 18px 18px 22px]", _noFrontPlate: "[14px 16px 16px]" },
    backgroundColor: "ink.900",
    boxShadow: { base: "0 0 0 3px {colors.text}", _noFrontPlate: "none" },
    color: "text",
  }),
  callFitted: css.raw({
    inlineSize: { base: "fit-content", _noFrontPlate: "auto" },
    marginInline: "auto",
    padding: { base: "[14px 16px]", _noFrontPlate: "[14px 16px]" },
  }),
};
