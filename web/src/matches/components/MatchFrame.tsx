import { Text } from "@astryxdesign/core/Text";
import { Icon } from "@astryxdesign/core/Icon";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { HStack, Stack } from "@astryxdesign/core/Stack";
import { spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { useSignInSearch } from "#/auth/useSignInSearch.ts";
import type { GameFullscreenMode } from "#/canvas_courier/index.ts";
import { matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { matchType } from "#/matches/components/matchLayout.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { arrivalFocusProps } from "#/ui/arrivalFocus.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { Button } from "#/ui/Button.tsx";
import { IconEye, IconFullScreen, IconRefresh } from "#/ui/icons.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { ShellMode } from "#/ui/ShellMode.tsx";
import { SIDEWAYS_QUERY, UPRIGHT_PHONE_QUERY } from "#/ui/layout.ts";
import { useDockSettle } from "#/matches/components/dock_settle.ts";
import type { TapGuard } from "#/matches/components/tap_guard.ts";
import { useQuietTip } from "#/components/tip_quiet.ts";

const INSET_TOP = "env(safe-area-inset-top, 0px)";
const INSET_BOTTOM = "env(safe-area-inset-bottom, 0px)";

/** What the board leaves each army on a desktop, at the least. */
const FLANK_MIN = 188;
export const FLANKS_MIN = 2 * FLANK_MIN;
/** The step keys under a replay's board, which the board leaves room for. */
export const FOOT_HEIGHT = 56;
/** The least the middle takes: a small map still has room for its menus and step keys. */
const MIDDLE_MIN = 560;

/**
 * How the match screen is laid out: `desk`, the board between two armies;
 * `side`, the same on a phone held sideways, with the phone's keys under the
 * far army; `phone`, a scoreline, the board and the dock. Null until the page
 * has read it (on the server, and in the first paint that hydrates it).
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
      {...stylex.props(
        styles.screen,
        fullscreenMode !== "off" && styles.fullscreen,
        fullscreenMode === "immersive" && styles.immersive,
      )}
    >
      <ShellMode mode="pushed" />
      <VisuallyHidden>
        <h1 {...arrivalFocusProps}>{heading}</h1>
      </VisuallyHidden>
      {showsFlanks ? <Stack xstyle={[styles.flank, styles.near]}>{near}</Stack> : null}
      {showsPhone ? (
        <section aria-label="Armies" {...stylex.props(styles.scoreline)}>
          {scoreline}
        </section>
      ) : null}
      <section aria-label="Board" {...stylex.props(styles.table)}>
        {table}
        {showsTouch ? <Stack xstyle={styles.floating}>{floating}</Stack> : null}
      </section>
      {foot !== undefined && showsFlanks ? (
        <footer {...stylex.props(styles.foot)}>{foot}</footer>
      ) : null}
      {showsFlanks ? <Stack xstyle={[styles.flank, styles.far]}>{far}</Stack> : null}
      {showsTouch ? (
        <footer inert={hasOrders} {...stylex.props(styles.dock)}>
          {dock}
        </footer>
      ) : null}
      {showsTouch && hasOrders ? (
        <section aria-label="Orders" {...stylex.props(styles.ordersArea)}>
          {orders}
        </section>
      ) : null}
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
      icon={<Icon icon={IconFullScreen} />}
      isIconOnly
      label={isFullscreen ? "Exit full screen" : "Full screen"}
      onClick={isFullscreen ? onExit : onEnter}
      tooltip={isFullscreen ? "Exit full screen (Esc)" : "Full screen"}
      variant="secondary"
      xstyle={[matchKeyStyles.outline, matchKeyStyles.square, matchKeyStyles.bare]}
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
    <HStack as="span" role="status" xstyle={styles.connection}>
      {status === "connected" ? (
        <VisuallyHidden>Connected</VisuallyHidden>
      ) : status === "stopped" ? (
        "Disconnected"
      ) : status === "reconnecting" ? (
        "Reconnecting"
      ) : (
        "Connecting"
      )}
    </HStack>
  );
}

/** A spectator's tag: they are watching, not playing. */
export function WatchingTag({ hasFog }: { hasFog: boolean }) {
  // Raw span: Astryx components drop `title`, and this tooltip is its label.
  return (
    <span
      title={hasFog ? "Fog: you see only what is public" : "The whole board is visible"}
      {...stylex.props(styles.watching)}
    >
      <Icon icon={IconEye} size="xsm" />
      Watching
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
    <HStack
      align="center"
      gap={2}
      role={tone === "danger" ? "alert" : "status"}
      wrap="wrap"
      xstyle={[styles.notice, tone === "info" && styles.noticeInfo]}
    >
      <Stack as="span" xstyle={styles.noticeText}>
        <b {...stylex.props(styles.noticeTitle)}>{title}</b>
        {description ? (
          <Text color="inherit" type="inherit">
            {description}
          </Text>
        ) : null}
      </Stack>
      {action}
    </HStack>
  );
}

/** The way out of a notice of something that failed: ask for it again. */
export function TryAgainKey({ onPress }: { onPress: () => void }) {
  return (
    <Button
      icon={<Icon icon={IconRefresh} />}
      label="Try again"
      onClick={onPress}
      variant="secondary"
    />
  );
}

/** The site has a new version, which this page is not: only a reload goes on. */
export function NewVersionNotice() {
  return (
    <MatchNotice
      action={
        <Button
          icon={<Icon icon={IconRefresh} />}
          label="Reload"
          onClick={() => window.location.reload()}
          variant="secondary"
        />
      }
      description="Reload the page to keep playing."
      title="A new version is available"
    />
  );
}

export function ReconnectKey({ onPress }: { onPress: () => void }) {
  return (
    <Button
      icon={<Icon icon={IconRefresh} />}
      label="Reconnect"
      onClick={onPress}
      variant="secondary"
    />
  );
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
      xstyle={styles.dockFill}
    />
  ) : (
    <RouterButton label="Sign in" search={search} to="/auth" variant="secondary" />
  );
}

/**
 * An icon key in the color of the ground it stands on. With `href` it is a
 * link to a file (Download the replay archive) rather than a command.
 */
export function InkIconKey({
  href,
  icon,
  isDisabled,
  isPressed,
  label,
  onPress,
  xstyle,
}: {
  icon: typeof IconEye;
  isDisabled?: boolean;
  /** Set for a key that stays down. */
  isPressed?: boolean;
  label: string;
  xstyle?: stylex.StyleXStyles;
} & ({ href: string; onPress?: never } | { href?: never; onPress: () => void })) {
  const link = href === undefined ? {} : ({ as: "a", href } as const);
  // A key a closing sheet hands the focus back to keeps its tooltip shut.
  const { ref, tip } = useQuietTip(label, label);
  return (
    <>
      <Button
        {...link}
        aria-pressed={isPressed}
        icon={<Icon icon={icon} />}
        isDisabled={isDisabled}
        isIconOnly
        label={label}
        onClick={onPress}
        ref={ref}
        variant="secondary"
        xstyle={[
          matchKeyStyles.outline,
          matchKeyStyles.square,
          isPressed && matchKeyStyles.pressed,
          xstyle,
        ]}
      />
      {tip}
    </>
  );
}

export function DockRow({
  children,
  guard = null,
  onEndTurnAsk = () => {},
  returns = 0,
}: {
  children: ReactNode;
  /** The page's {@link TapGuard}, with what it is told ({@link useDockSettle}). */
  guard?: { current: TapGuard } | null;
  onEndTurnAsk?: () => void;
  returns?: number;
}) {
  const { settleMs, onClickCapture } = useDockSettle(guard, returns, onEndTurnAsk);
  return (
    <HStack
      align="stretch"
      onClickCapture={onClickCapture}
      xstyle={[styles.dockRow, settleMs > 0 && styles.dockSettling(`${Math.round(settleMs)}ms`)]}
    >
      {children}
    </HStack>
  );
}

/** What the dock says where there is nothing to press: who moves, or the connection. */
export function WaitCell({ children }: { children: ReactNode }) {
  return (
    <HStack align="center" as="span" xstyle={styles.waitCell}>
      {children}
    </HStack>
  );
}

const dockFadeIn = stylex.keyframes({
  from: { opacity: 0 },
  to: { opacity: 1 },
});

const PHONE = pageLayout.uprightPhoneMedia;
const SIDE = pageLayout.sidewaysMedia;

const styles = stylex.create({
  screen: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr) var(--board-w, calc(100% - 464px)) minmax(0, 1fr)",
      [PHONE]: "minmax(0, 1fr)",
      [SIDE]: "clamp(132px, 26%, 172px) minmax(0, 1fr) clamp(132px, 26%, 172px)",
    },
    gridTemplateRows: {
      default: "minmax(0, 1fr) auto",
      [PHONE]: "auto minmax(0, 1fr) auto",
      [SIDE]: "minmax(0, 1fr) auto auto",
    },
    gridTemplateAreas: {
      default: '"near table far" "near foot far"',
      [PHONE]: '"score" "table" "dock"',
      [SIDE]: '"near table far" "near table dock" "foot foot foot"',
    },
    // AppShell pads the page by both insets. A phone's dock pads the home
    // indicator itself, in its own color, so the screen hangs into that one.
    blockSize: {
      default: `calc(100dvh - ${INSET_TOP} - ${INSET_BOTTOM})`,
      [PHONE]: `calc(100dvh - ${INSET_TOP})`,
      [SIDE]: `calc(100dvh - ${INSET_TOP})`,
    },
    marginBlockEnd: {
      default: 0,
      [PHONE]: `calc(-1 * ${INSET_BOTTOM})`,
      [SIDE]: `calc(-1 * ${INSET_BOTTOM})`,
    },
    // Upright, a window too short for its rows scrolls. No other layout may
    // outgrow the window: a finger on the board pans it, so End turn past the
    // fold is out of reach.
    minBlockSize: { default: null, [PHONE]: "420px" },
    inlineSize: "100%",
    paddingInline: "env(safe-area-inset-left) env(safe-area-inset-right)",
    overflow: "hidden",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInk,
  },
  // Out of the shell, nothing around the screen pads its insets; the screen
  // does. A phone's dock pads the bottom one itself.
  fullscreen: {
    blockSize: "100dvh",
    // Nothing scrolls round a full screen.
    minBlockSize: 0,
    marginBlockEnd: 0,
    paddingBlockStart: INSET_TOP,
    paddingBlockEnd: { default: INSET_BOTTOM, [PHONE]: 0, [SIDE]: 0 },
  },
  immersive: {
    position: "fixed",
    inset: 0,
    zIndex: 100,
  },
  flank: {
    display: { default: "block", [PHONE]: "none" },
    containerName: "flank",
    containerType: "size",
    minBlockSize: 0,
    minInlineSize: 0,
  },
  near: { gridArea: "near" },
  far: { gridArea: "far" },
  scoreline: {
    gridArea: "score",
    display: { default: "none", [PHONE]: "block" },
    minInlineSize: 0,
  },
  table: {
    gridArea: "table",
    position: "relative",
    display: "grid",
    minBlockSize: 0,
    minInlineSize: 0,
  },
  floating: {
    display: { default: "none", [PHONE]: "contents", [SIDE]: "contents" },
  },
  foot: {
    gridArea: "foot",
    display: { default: "block", [PHONE]: "none" },
    minInlineSize: 0,
    blockSize: `${FOOT_HEIGHT}px`,
  },
  ordersArea: {
    gridColumn: { default: "1 / -1", [SIDE]: "2 / -1" },
    gridRow: "1 / -1",
    alignSelf: "end",
    display: { default: "none", [PHONE]: "block", [SIDE]: "block" },
    zIndex: 3,
    // A transport's unload rows can outgrow a phone held sideways; they scroll
    // rather than rise off the screen.
    maxBlockSize: "70dvh",
    overflowY: "auto",
    overscrollBehavior: "contain",
  },
  dock: {
    gridArea: "dock",
    display: { default: "none", [PHONE]: "block", [SIDE]: "block" },
    minInlineSize: 0,
  },
  connection: {
    fontSize: matchType.figure,
    fontWeight: 700,
    whiteSpace: "nowrap",
  },
  watching: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-1-5"],
    fontSize: matchType.figure,
    fontWeight: 700,
  },
  notice: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: awbrnVars.spacing2_5,
    paddingBlock: awbrnVars.spacing2_5,
    paddingInline: awbrnVars.spacing3_5,
    backgroundColor: awbrnVars.ink950,
    boxShadow: `inset 3px 0 0 ${awbrnVars.danger}`,
    color: awbrnVars.textOnInkSecondary,
    fontSize: matchType.note,
    lineHeight: 1.35,
  },
  noticeInfo: {
    boxShadow: `inset 3px 0 0 ${awbrnVars.mark}`,
  },
  noticeText: {
    display: "grid",
    gap: spacingVars["--spacing-0-5"],
    flexGrow: 1,
    flexBasis: `calc(5 * ${spacingVars["--spacing-8"]})`,
    minInlineSize: 0,
  },
  noticeTitle: {
    color: awbrnVars.textOnInkStrong,
    fontSize: matchType.small,
    fontWeight: 700,
  },
  dockRow: {
    gap: spacingVars["--spacing-2"],
    paddingBlockStart: spacingVars["--spacing-2"],
    paddingInline: awbrnVars.spacing2_5,
    paddingBlockEnd: {
      default: `calc(${spacingVars["--spacing-3"]} + ${INSET_BOTTOM})`,
      [SIDE]: `calc(${awbrnVars.spacing2_5} + ${INSET_BOTTOM})`,
    },
  },
  /** The dock coming back after a review fades in over what is left of its window. */
  dockSettling: (duration: string) => ({
    animationName: {
      default: dockFadeIn,
      [pageLayout.reducedMotionMedia]: "none",
    },
    animationDuration: duration,
    animationTimingFunction: "ease-out",
    animationFillMode: "both",
  }),
  /** A dock key that takes the room the connection or the mover would. */
  dockFill: {
    flexGrow: 1,
    minInlineSize: 0,
    blockSize: "56px",
  },
  waitCell: {
    flexGrow: 1,
    minInlineSize: 0,
    minBlockSize: { default: "56px", [SIDE]: "44px" },
    paddingInline: spacingVars["--spacing-1"],
    fontSize: matchType.body,
    fontWeight: 800,
    lineHeight: 1.2,
  },
});
