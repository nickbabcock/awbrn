import { useEffect, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { useSignInSearch } from "#/auth/useSignInSearch.ts";
import type { GameFullscreenMode } from "#/canvas_courier/index.ts";
import { matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { arrivalFocusProps } from "#/ui/arrivalFocus.ts";
import { RouterButton } from "#/ui/links.tsx";
import { Button } from "#/ui/Button.tsx";
import { IconEye, IconFullScreen, IconRefresh } from "#/ui/icons.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { ShellMode } from "#/ui/ShellMode.tsx";
import { SIDEWAYS_QUERY, UPRIGHT_PHONE_QUERY } from "#/ui/layout.ts";
import { useDockSettle, type DockSettle } from "#/matches/components/dock_settle.ts";
import { useTipQuiet } from "#/components/tip_quiet.ts";
import { Tooltip } from "#/ui/Tooltip.tsx";
import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";
import type { SystemStyleObject } from "#styled/types";

/** What the board leaves each army on a desktop, at the least. */
const FLANK_MIN = 208;
export const FLANKS_MIN = 2 * FLANK_MIN;
/** The step keys under a replay's board, which the board leaves room for. */
export const FOOT_HEIGHT = 56;
/** What people say under a desktop's board, which leaves room for it too. */
export const FOOT_TALL = 120;
/** The least the middle takes, where the armies leave it: room for a small map's menus and step keys. */
const MIDDLE_MIN = 560;

/**
 * How the match screen is laid out: `desk`, the board between two armies;
 * `side`, the same on a phone held sideways; `phone`, a scoreline, the board and the dock.
 * Null until the page has read it.
 */
export type MatchMode = "desk" | "side" | "phone";

export function useMatchMode(): MatchMode | null {
  const [mode, setMode] = useState<MatchMode | null>(null);
  useEffect(() => {
    const phone = window.matchMedia(UPRIGHT_PHONE_QUERY);
    const side = window.matchMedia(SIDEWAYS_QUERY);
    const read = () => setMode(phone.matches ? "phone" : side.matches ? "side" : "desk");
    read();
    phone.addEventListener("change", read);
    side.addEventListener("change", read);
    return () => {
      phone.removeEventListener("change", read);
      side.removeEventListener("change", read);
    };
  }, []);
  return mode;
}

/**
 * The match and the replay viewer: the board at the window's full height
 * between two armies, each standing on its own color. One DOM: the canvas box
 * is never remounted from one mode to another.
 *
 * `surfaceRef` is the element full screen takes, so the armies and the dock
 * come with the board.
 *
 * `orders` (phones) stand over the dock, rising over the board's foot, so the
 * board never resizes under the unit being ordered.
 */
export function MatchFrame({
  boardWidth,
  dock,
  far,
  floating,
  foot,
  fullscreenMode,
  heading,
  label,
  mode,
  moment,
  near,
  orders,
  scoreline,
  surfaceRef,
  table,
}: {
  /** How wide the board's box is on a desktop; the armies take the rest. */
  boardWidth: number | null;
  /** A phone's keys. */
  dock?: ReactNode;
  far: ReactNode;
  /** A phone's keys over the board. */
  floating?: ReactNode;
  /** The step keys under the board, off an upright phone. */
  foot?: ReactNode;
  fullscreenMode: GameFullscreenMode;
  /** The page's title: whose turn it is, or the moment being read. */
  heading: string;
  label: string;
  mode: MatchMode | null;
  /** What crosses the whole screen ({@link MatchMoment}). */
  moment: ReactNode;
  near: ReactNode;
  orders?: ReactNode;
  scoreline: ReactNode;
  surfaceRef: RefObject<HTMLElement | null>;
  table: ReactNode;
}) {
  // Each mode mounts only its own regions, so a name or a key is in the page
  // once: hidden twins would be found first by search and by tests. Until the
  // page knows its mode, all are mounted and the CSS below shows those that fit.
  const showsFlanks = mode !== "phone";
  const showsPhone = mode !== "desk" && mode !== "side";
  const showsTouch = mode !== "desk";
  const hasOrders = orders !== undefined && orders !== null;
  const width = boardWidth === null ? undefined : `${Math.max(boardWidth, MIDDLE_MIN)}px`;
  return (
    <section
      aria-label={label}
      ref={surfaceRef}
      style={{ "--board-w": width } as CSSProperties}
      className={css(
        styles.screen,
        fullscreenMode !== "off" && styles.fullscreen,
        fullscreenMode === "immersive" && styles.immersive,
      )}
    >
      <ShellMode mode="pushed" />
      <VisuallyHidden>
        <h1 {...arrivalFocusProps}>{heading}</h1>
      </VisuallyHidden>
      {showsFlanks ? (
        <div
          className={css({ display: "flex", flexDirection: "column" }, styles.flank, styles.near)}
        >
          {near}
        </div>
      ) : null}
      {showsPhone ? (
        <section aria-label="Armies" className={css(styles.scoreline)}>
          {scoreline}
        </section>
      ) : null}
      <section aria-label="Board" className={css(styles.table)}>
        {table}
        {showsTouch ? <div className={css(styles.floating)}>{floating}</div> : null}
      </section>
      {foot !== undefined && showsFlanks ? (
        <footer className={css(styles.foot)}>{foot}</footer>
      ) : null}
      {showsFlanks ? (
        <div
          className={css({ display: "flex", flexDirection: "column" }, styles.flank, styles.far)}
        >
          {far}
        </div>
      ) : null}
      {showsTouch ? (
        <footer inert={hasOrders} className={css(styles.dock)}>
          {dock}
        </footer>
      ) : null}
      {showsTouch && hasOrders ? (
        <section aria-label="Orders" className={css(styles.ordersArea)}>
          {orders}
        </section>
      ) : null}
      {moment}
    </section>
  );
}

/** Whether the browser can hand an element the screen (iOS Safari cannot). */
export function useFullscreenEnabled(): boolean {
  const [isEnabled, setIsEnabled] = useState(false);
  useEffect(() => {
    setIsEnabled(document.fullscreenEnabled === true);
  }, []);
  return isEnabled;
}

/** Full screen, and back out of it. */
export function FullscreenKey({
  isFullscreen,
  onEnter,
  onExit,
}: {
  isFullscreen: boolean;
  onEnter: () => void;
  onExit: () => void;
}) {
  return (
    <Button
      aria-pressed={isFullscreen}
      icon={<IconFullScreen />}
      isIconOnly
      label={isFullscreen ? "Exit full screen" : "Full screen"}
      onClick={isFullscreen ? onExit : onEnter}
      tooltip={isFullscreen ? "Exit full screen (Esc)" : "Full screen"}
      variant="secondary"
      css={css.raw(quietKey.outline, matchKeyStyles.square, matchKeyStyles.bare)}
    />
  );
}

/**
 * The match connection: the first one, a live one, one that dropped, a first
 * one the server refused, one stopped for good (its notice says why and what
 * to do), or none, because the viewer is signed out.
 */
export type MatchConnection =
  | "connected"
  | "connecting"
  | "reconnecting"
  | "refused"
  | "signedOut"
  | "stopped";

/**
 * The live connection in a word, while it is not live. One status element
 * across every state, so a drop is announced as a change to it rather than
 * lost in a freshly mounted region.
 */
export function ConnectionState({ status }: { status: MatchConnection }) {
  if (status === "signedOut") return null;
  return (
    <span role="status" className={css(styles.connection)}>
      {status === "connected" ? (
        <VisuallyHidden>Connected</VisuallyHidden>
      ) : status === "stopped" ? (
        "Disconnected"
      ) : status === "reconnecting" ? (
        "Reconnecting"
      ) : (
        "Connecting"
      )}
    </span>
  );
}

export function MatchNotice({
  action,
  description,
  title,
  tone = "danger",
}: {
  action?: ReactNode;
  description?: string;
  title: string;
  tone?: "danger" | "info";
}) {
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={css(styles.notice, tone === "info" && styles.noticeInfo)}
    >
      <span className={css(styles.noticeText)}>
        <b className={css(styles.noticeTitle)}>{title}</b>
        {description ? <span>{description}</span> : null}
      </span>
      {action}
    </div>
  );
}

/** The way out of a notice of something that failed: ask for it again. */
export function TryAgainKey({ onPress }: { onPress: () => void }) {
  return <Button icon={<IconRefresh />} label="Try again" onClick={onPress} variant="secondary" />;
}

/** The site has a new version, which this page is not: only a reload goes on. */
export function NewVersionNotice() {
  return (
    <MatchNotice
      action={
        <Button
          icon={<IconRefresh />}
          label="Reload"
          onClick={() => window.location.reload()}
          variant="secondary"
        />
      }
      title="A new version is available"
    />
  );
}

export function ReconnectKey({ onPress }: { onPress: () => void }) {
  return <Button icon={<IconRefresh />} label="Reconnect" onClick={onPress} variant="secondary" />;
}

/**
 * Sign in, for a signed-out viewer of a match: the recovery key of the
 * desktop notice, or filling the phone dock where the connection would be.
 */
export function SignInKey({ size }: { size: "notice" | "dock" }) {
  const search = useSignInSearch();
  return size === "dock" ? (
    <RouterButton
      label="Sign in"
      search={search}
      size="lg"
      to="/auth"
      variant="primary"
      css={styles.dockFill}
    />
  ) : (
    <RouterButton label="Sign in" search={search} to="/auth" variant="secondary" />
  );
}

/** An icon key in the color of the ground it stands on. */
export function InkIconKey({
  icon: Icon,
  isDisabled,
  label,
  onPress,
  css: cssProp,
}: {
  icon: typeof IconEye;
  isDisabled?: boolean;
  label: string;
  onPress: () => void;
  css?: SystemStyleObject;
}) {
  // A key a closing sheet hands the focus back to keeps its tooltip shut.
  const isHeldShut = useTipQuiet();
  return (
    <Tooltip content={label} isHeldShut={isHeldShut}>
      <Button
        icon={<Icon />}
        isDisabled={isDisabled}
        isIconOnly
        label={label}
        onClick={onPress}
        variant="secondary"
        css={css.raw(quietKey.outline, matchKeyStyles.square, cssProp)}
      />
    </Tooltip>
  );
}

export function DockRow({ children, settle }: { children: ReactNode; settle?: DockSettle }) {
  const { settleMs, onClickCapture } = useDockSettle(settle);
  return (
    <div
      onClickCapture={onClickCapture}
      className={css(styles.dockRow, settleMs > 0 && styles.dockSettling)}
      style={{ animationDuration: settleMs > 0 ? `${Math.round(settleMs)}ms` : undefined }}
    >
      {children}
    </div>
  );
}

/** What the dock says where there is nothing to press: who moves, or the connection. */
export function WaitCell({ children }: { children: ReactNode }) {
  return <span className={css(styles.waitCell)}>{children}</span>;
}

const styles = {
  screen: css.raw({
    position: "relative",
    display: "grid",
    gridTemplateColumns: {
      base: `minmax(0, 1fr) min(var(--board-w, calc(100% - 464px)), calc(100% - ${FLANKS_MIN}px)) minmax(0, 1fr)`,
      _upright: "minmax(0, 1fr)",
      _sideways: "clamp(132px, 26%, 172px) minmax(0, 1fr) clamp(132px, 26%, 172px)",
    },
    gridTemplateRows: {
      base: "minmax(0, 1fr) auto",
      _upright: "auto minmax(0, 1fr) auto",
      _sideways: "minmax(0, 1fr) auto auto",
    },
    gridTemplateAreas: {
      base: '"near table far" "near foot far"',
      _upright: '"score" "table" "dock"',
      _sideways: '"near table far" "near table dock" "foot foot foot"',
    },
    // AppShell pads the page by both insets. A phone's dock pads the home
    // indicator itself, in its own color, so the screen hangs into that one.
    blockSize: {
      base: "calc(100dvh - var(--notice-space) - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px))",
      _upright: "calc(100dvh - var(--notice-space) - env(safe-area-inset-top, 0px))",
      _sideways: "calc(100dvh - var(--notice-space) - env(safe-area-inset-top, 0px))",
    },
    marginBlockEnd: {
      base: "0",
      _upright: "[calc(-1 * env(safe-area-inset-bottom, 0px))]",
      _sideways: "[calc(-1 * env(safe-area-inset-bottom, 0px))]",
    },
    // Upright, a window too short for its rows scrolls. No other layout may
    // outgrow the window: a finger on the board pans it, so End turn past the
    // fold is out of reach.
    minBlockSize: { _upright: "420px" },
    inlineSize: "100%",
    paddingInline: "[env(safe-area-inset-left) env(safe-area-inset-right)]",
    overflow: "hidden",
    backgroundColor: "ink.900",
    color: "text.body",
  }),
  // Out of the shell, nothing around the screen pads its insets; the screen
  // does. A phone's dock pads the bottom one itself.
  fullscreen: css.raw({
    blockSize: { base: "100dvh", _upright: "100dvh", _sideways: "100dvh" },
    // Nothing scrolls round a full screen.
    minBlockSize: { base: "0", _upright: "0" },
    marginBlockEnd: { base: "0", _upright: "0", _sideways: "0" },
    paddingBlockStart: "[env(safe-area-inset-top, 0px)]",
    paddingBlockEnd: { base: "[env(safe-area-inset-bottom, 0px)]", _upright: "0", _sideways: "0" },
  }),
  // Over the page, under what opens from the board.
  immersive: css.raw({ position: "fixed", inset: "0", zIndex: "45" }),
  flank: css.raw({
    display: { base: "block", _upright: "none" },
    containerName: "flank",
    containerType: "size",
    minBlockSize: "0",
    minInlineSize: "0",
  }),
  near: css.raw({ gridArea: "near" }),
  far: css.raw({ gridArea: "far" }),
  scoreline: css.raw({
    gridArea: "score",
    display: { base: "none", _upright: "block" },
    minInlineSize: "0",
  }),
  table: css.raw({
    gridArea: "table",
    position: "relative",
    display: "grid",
    minBlockSize: "0",
    minInlineSize: "0",
  }),
  floating: css.raw({
    flexDirection: "column",
    display: { base: "none", _upright: "contents", _sideways: "contents" },
  }),
  foot: css.raw({
    gridArea: "foot",
    display: { base: "grid", _upright: "none" },
    minInlineSize: "0",
    // A tablet's narrow board leaves the scrubber a second row.
    minBlockSize: "56px",
  }),
  ordersArea: css.raw({
    gridColumn: { base: "1 / -1", _sideways: "2 / -1" },
    gridRow: "1 / -1",
    alignSelf: "end",
    display: { base: "none", _upright: "block", _sideways: "block" },
    zIndex: "3",
    // A transport's unload rows can outgrow a phone held sideways; they scroll
    // rather than rise off the screen.
    maxBlockSize: "70dvh",
    overflowY: "auto",
    overscrollBehavior: "contain",
  }),
  dock: css.raw({
    gridArea: "dock",
    display: { base: "none", _upright: "block", _sideways: "block" },
    minInlineSize: "0",
  }),
  connection: css.raw({
    display: "flex",
    fontSize: "12.5",
    fontWeight: "700",
    whiteSpace: "nowrap",
  }),
  notice: css.raw({
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "2.5",
    paddingBlock: "2.5",
    paddingInline: "3.5",
    backgroundColor: "ink.950",
    boxShadow: "inset 3px 0 0 {colors.danger}",
    color: "text.secondary",
    fontSize: "13",
    lineHeight: "1.35",
  }),
  noticeInfo: css.raw({ boxShadow: "inset 3px 0 0 {colors.mark}" }),
  noticeText: css.raw({
    flexDirection: "column",
    display: "grid",
    gap: "0.5",
    flexGrow: "1",
    flexBasis: "calc(5 * {spacing.8})",
    minInlineSize: "0",
  }),
  noticeTitle: css.raw({ color: "text", fontSize: "14", fontWeight: "700" }),
  dockRow: css.raw({
    display: "flex",
    alignItems: "stretch",
    gap: "2",
    paddingBlockStart: "2",
    paddingInline: "2.5",
    paddingBlockEnd: {
      base: "[calc({spacing.3} + env(safe-area-inset-bottom, 0px))]",
      _sideways: "[calc({spacing.2.5} + env(safe-area-inset-bottom, 0px))]",
    },
  }),
  /** The dock coming back after a review fades in over what is left of its window. */
  dockSettling: css.raw({
    animationName: { base: "appear", _reducedMotion: "none" },
    animationTimingFunction: "[ease-out]",
    animationFillMode: "both",
  }),
  /** A dock key that takes the room the connection or the mover would. */
  dockFill: css.raw({
    flexGrow: "1",
    minInlineSize: "0",
    blockSize: { base: "56px", _coarse: "56px" },
  }),
  waitCell: css.raw({
    display: "flex",
    alignItems: "center",
    flexGrow: "1",
    minInlineSize: "0",
    minBlockSize: { base: "56px", _sideways: "44px" },
    paddingInline: "1",
    fontSize: "15",
    fontWeight: "800",
    lineHeight: "1.2",
  }),
};
