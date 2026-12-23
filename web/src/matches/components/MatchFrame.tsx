import { Text } from "@astryxdesign/core/Text";
import { Icon } from "@astryxdesign/core/Icon";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { borderVars, radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useState, type ReactNode, type RefObject } from "react";
import { useSignInSearch } from "#/auth/useSignInSearch.ts";
import type { GameFullscreenMode } from "#/canvas_courier/index.ts";
import { CancelMark } from "#/components/CoStamp.tsx";
import { UiSprite } from "#/components/UiSprite.tsx";
import { matchLayout, matchType } from "#/matches/components/matchLayout.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { AirmailBand } from "#/ui/AirmailBand.tsx";
import { arrivalFocusProps } from "#/ui/arrivalFocus.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { Button } from "#/ui/Button.tsx";
import { figureStyles } from "#/ui/Figure.tsx";
import { IconEye, IconFullScreen, IconRefresh } from "#/ui/icons.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { Postmark } from "#/ui/Postmark.tsx";
import { ShellMode } from "#/ui/ShellMode.tsx";
import { PHONE_QUERY } from "#/ui/layout.ts";
import { useDockSettle } from "#/matches/components/dock_settle.ts";
import type { TapGuard } from "#/matches/components/tap_guard.ts";
import { useQuietTip } from "#/components/tip_quiet.ts";

const INSET_TOP = "env(safe-area-inset-top, 0px)";
const INSET_BOTTOM = "env(safe-area-inset-bottom, 0px)";

/**
 * The match and the replay viewer, as one pushed screen: a stage beside a rail
 * on desktop, a column on a phone. One DOM: the canvas box is never remounted
 * between the two.
 *
 * Each safe-area inset is counted once. AppShell pads its header with the top
 * inset (the navy header stays, empty, over a phone's turn line) and main
 * with the bottom one. On desktop the screen is the window less both, as the
 * paper page is. On a phone the dock (and every dock that takes its place)
 * pads the home indicator itself in ink, so the screen hangs into main's
 * bottom padding rather than leaving a strip of paper under the dock.
 *
 * `surfaceRef` is the element full screen takes, so the rail and the dock come
 * with the board.
 *
 * `orders` (phone) stand over the tile row and the dock, rising over the
 * board's foot when they need more room, so the board never resizes under the
 * unit being ordered.
 */
export function MatchFrame({
  dock,
  foot,
  fullscreenMode,
  label,
  orders,
  phoneArmies,
  rail,
  railFoot,
  strip,
  surfaceRef,
  table,
  tileRow,
  turnLine,
}: {
  dock?: ReactNode;
  foot?: ReactNode;
  fullscreenMode: GameFullscreenMode;
  label: string;
  orders?: ReactNode;
  phoneArmies?: ReactNode;
  rail: ReactNode;
  railFoot?: ReactNode;
  strip: ReactNode;
  surfaceRef: RefObject<HTMLElement | null>;
  table: ReactNode;
  tileRow?: ReactNode;
  turnLine: ReactNode;
}) {
  // Each width mounts only its own regions, so a name or a key is in the page
  // once: hidden twins would be found first by search and by tests. Until the
  // page knows its width (the server's render, and the first paint after it)
  // both are mounted and the CSS below shows the one that fits, so a phone
  // opens on its own turn line, Back key and dock rather than a bare table.
  const width = useScreenWidth();
  const showsDesktop = width !== "phone";
  const showsPhone = width !== "desktop";
  const hasOrders = orders !== undefined && orders !== null;
  return (
    <section
      aria-label={label}
      ref={surfaceRef}
      {...stylex.props(
        styles.screen,
        fullscreenMode !== "off" && styles.fullscreen,
        fullscreenMode === "immersive" && styles.immersive,
        foot === undefined && styles.noFoot,
      )}
    >
      <ShellMode mode="pushed" />
      {showsDesktop ? (
        <section aria-label="Turn" {...arrivalFocusProps} {...stylex.props(styles.strip)}>
          {strip}
        </section>
      ) : null}
      {showsPhone ? (
        <section aria-label="Turn" {...arrivalFocusProps} {...stylex.props(styles.turnLine)}>
          {turnLine}
        </section>
      ) : null}
      {showsPhone ? (
        <section aria-label="Armies" {...stylex.props(styles.phoneArmies)}>
          {phoneArmies}
        </section>
      ) : null}
      <section aria-label="Board" {...stylex.props(styles.table)}>
        {table}
      </section>
      {showsPhone ? (
        <section aria-label="Tile" inert={hasOrders} {...stylex.props(styles.tileRow)}>
          {tileRow}
        </section>
      ) : null}
      {foot !== undefined && showsDesktop ? (
        <footer {...stylex.props(styles.foot)}>{foot}</footer>
      ) : null}
      {showsPhone ? (
        <footer inert={hasOrders} {...stylex.props(styles.dock)}>
          {dock}
        </footer>
      ) : null}
      {showsPhone && hasOrders ? (
        <section aria-label="Orders" {...stylex.props(styles.ordersArea)}>
          <VStack xstyle={styles.orders}>{orders}</VStack>
        </section>
      ) : null}
      {showsDesktop ? (
        <aside aria-label="Armies" {...stylex.props(styles.rail)}>
          <VStack xstyle={styles.railScroll}>{rail}</VStack>
          {railFoot ? (
            <HStack align="center" as="footer" gap={2} xstyle={styles.railFoot}>
              {railFoot}
            </HStack>
          ) : null}
        </aside>
      ) : null}
    </section>
  );
}

/**
 * Which width the screen is laid out for, or null until the page has read it
 * (on the server, and in the first paint that hydrates its markup).
 */
function useScreenWidth(): "phone" | "desktop" | null {
  const [width, setWidth] = useState<"phone" | "desktop" | null>(null);
  useEffect(() => {
    const query = window.matchMedia(PHONE_QUERY);
    const read = () => setWidth(query.matches ? "phone" : "desktop");
    read();
    query.addEventListener("change", read);
    return () => query.removeEventListener("change", read);
  }, []);
  return width;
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
      variant="on-ink"
      xstyle={styles.iconKey}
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
 * The live connection, as a dot, and a word when it is not live. On a phone
 * the dock says the word, so the turn line gives the word to assistive tech
 * alone. Warn means a connection that dropped: nothing has gone wrong with a
 * first one yet, and a refused first one is still being tried.
 */
export function ConnectionState({ status }: { status: MatchConnection }) {
  if (status === "signedOut") return null;
  const isLive = status === "connected";
  const isFirst = status !== "reconnecting" && status !== "stopped";
  // One status element across every state, so a drop is announced as a change
  // to it rather than lost in a freshly mounted region.
  return (
    <HStack
      as="span"
      role="status"
      xstyle={[styles.connection, !isLive && (isFirst ? styles.quiet : styles.warn)]}
    >
      <Stack
        as="span"
        aria-hidden="true"
        xstyle={[styles.dot, isLive ? styles.dotLive : isFirst ? styles.dotQuiet : styles.dotWarn]}
      />
      {isLive ? (
        <VisuallyHidden>Connected</VisuallyHidden>
      ) : (
        <Text color="inherit" type="inherit" xstyle={styles.connectionWord}>
          {isFirst ? "Connecting" : status === "stopped" ? "Disconnected" : "Reconnecting"}
        </Text>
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

/**
 * The desktop turn strip. `isDayNew` lands the postmark: the live day just
 * changed. `isLive` cancels the postmark and rings it with today's date: the
 * live match's day is being played; a replay or a review shows the day alone,
 * since today is not when it was played. `notice` heads the second line for
 * the moment it shows; on a phone held sideways, where the strip is no wider
 * than the rail, the clock makes room for it.
 */
export function TurnStrip({
  clock,
  day,
  isDayNew = false,
  isLive = false,
  isOwed,
  keys,
  notice,
  sub,
  title,
}: {
  clock?: ReactNode;
  day: number | null;
  isDayNew?: boolean;
  isLive?: boolean;
  isOwed: boolean;
  keys?: ReactNode;
  notice?: ReactNode;
  sub?: ReactNode;
  title: string;
}) {
  const ringText = useRingDate();
  return (
    <header {...stylex.props(styles.turnStrip)}>
      {isOwed ? <AirmailBand isOverlay thickness={5} /> : null}
      {day === null ? null : (
        <HStack as="span" xstyle={styles.postmarkGroup}>
          <Postmark
            figure={day}
            isNew={isDayNew}
            key={day}
            label={`Day ${day}`}
            ringText={(isLive && ringText) || undefined}
            tone="ink"
            word="DAY"
            xstyle={styles.stripPostmark}
          />
          {isLive ? <CancelMark xstyle={styles.cancel} /> : null}
        </HStack>
      )}
      <HStack as="span" xstyle={styles.who}>
        <h1 {...stylex.props(styles.title, styles.stripTitle)}>{title}</h1>
        {sub || notice ? (
          <HStack as="span" xstyle={styles.sub}>
            {notice}
            {sub}
          </HStack>
        ) : null}
      </HStack>
      <HStack as="span" xstyle={styles.stripEnd}>
        {clock ? (
          <HStack as="span" xstyle={[styles.stripClock, notice != null && styles.clockUnderNotice]}>
            {clock}
          </HStack>
        ) : null}
        {keys}
      </HStack>
    </header>
  );
}

export function StripClock({
  detail,
  label,
  pressure,
  value,
}: {
  /** The tooltip: the exact span left, or when the running clock runs out. */
  detail?: string;
  label: string;
  pressure: "steady" | "low" | "critical";
  value: string;
}) {
  // Raw span: Astryx components drop `title`.
  return (
    <span aria-label={label} role="timer" title={detail} {...stylex.props(styles.clock)}>
      <UiSprite name="Clock.png" />
      <Text
        color="inherit"
        type="inherit"
        aria-hidden="true"
        xstyle={[figureStyles.figure, styles.clockFigure, pressure !== "steady" && styles.clockLow]}
      >
        {value}
      </Text>
    </span>
  );
}

export function TurnLine({
  back,
  day,
  isDayNew = false,
  isTitleDim = false,
  keys,
  sub,
  title,
}: {
  back: ReactNode;
  day: number | null;
  /** The live day just changed: the postmark lands. */
  isDayNew?: boolean;
  isTitleDim?: boolean;
  keys?: ReactNode;
  sub?: ReactNode;
  title: string;
}) {
  return (
    <header {...stylex.props(styles.turnLineBar)}>
      {back}
      {day === null ? null : (
        <Postmark
          figure={day}
          isNew={isDayNew}
          key={day}
          label={`Day ${day}`}
          size={44}
          tone="ink"
        />
      )}
      <HStack as="span" xstyle={[styles.who, styles.lineWho]}>
        <h1 {...stylex.props(styles.title, styles.lineTitle, isTitleDim && styles.lineTitleDim)}>
          {title}
        </h1>
        {sub ? (
          <HStack as="span" xstyle={styles.lineSub}>
            {sub}
          </HStack>
        ) : null}
      </HStack>
      {keys ? (
        <HStack as="span" xstyle={styles.lineKeys}>
          {keys}
        </HStack>
      ) : null}
    </header>
  );
}

/** The postmark's ring date: today, `NOV 12 · 2026`. Client only. */
function useRingDate(): string | null {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    const now = new Date();
    const month = now.toLocaleString("en-US", { month: "short" }).toUpperCase();
    setText(`${month} ${now.getDate()} · ${now.getFullYear()}`);
  }, []);
  return text;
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
      variant="on-ink"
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
          variant="on-ink"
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
      variant="on-ink"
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
    <RouterButton label="Sign in" search={search} to="/auth" variant="on-ink" />
  );
}

export function DockKey({
  icon,
  isDisabled,
  label,
  onPress,
}: {
  icon: typeof IconEye;
  isDisabled?: boolean;
  label: string;
  onPress: () => void;
}) {
  const { ref, tip } = useQuietTip(label, label);
  return (
    <>
      <Button
        icon={<Icon icon={icon} xstyle={styles.dockGlyph} />}
        isDisabled={isDisabled}
        isIconOnly
        label={label}
        onClick={onPress}
        ref={ref}
        variant="on-ink"
        xstyle={styles.dockKey}
      />
      {tip}
    </>
  );
}

/**
 * An icon key on ink (rail foot, turn line). With `href` it is a link to a
 * file (Download the replay archive) rather than a command.
 */
export function InkIconKey({
  href,
  icon,
  isDisabled,
  label,
  onPress,
}: {
  icon: typeof IconEye;
  isDisabled?: boolean;
  label: string;
} & ({ href: string; onPress?: never } | { href?: never; onPress: () => void })) {
  const link = href === undefined ? {} : ({ as: "a", href } as const);
  // A key a closing sheet hands the focus back to keeps its tooltip shut.
  const { ref, tip } = useQuietTip(label, label);
  return (
    <>
      <Button
        {...link}
        icon={<Icon icon={icon} />}
        isDisabled={isDisabled}
        isIconOnly
        label={label}
        onClick={onPress}
        ref={ref}
        variant="on-ink"
        xstyle={styles.iconKey}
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
      gap={2}
      onClickCapture={onClickCapture}
      xstyle={[styles.dockRow, settleMs > 0 && styles.dockSettling(`${Math.round(settleMs)}ms`)]}
    >
      {children}
    </HStack>
  );
}

/** Their turn, in the dock: who is moving and their clock. */
export function WaitCell({
  clock,
  line,
  name,
}: {
  clock?: ReactNode;
  /**
   * The connection, not a player, is what is being waited on: the first one
   * (Text on ink 2), or one that dropped or stopped (warn).
   */
  line?: "connecting" | "reconnecting" | "stopped";
  name: string;
}) {
  return (
    <HStack as="span" xstyle={styles.waitCell}>
      <HStack
        as="span"
        xstyle={[
          styles.waitName,
          line === "connecting" && styles.quiet,
          line !== undefined && line !== "connecting" && styles.warn,
        ]}
      >
        <Stack
          as="span"
          aria-hidden="true"
          xstyle={[
            styles.dot,
            line === undefined
              ? styles.dotLive
              : line === "connecting"
                ? styles.dotQuiet
                : styles.dotWarn,
          ]}
        />
        <Text color="inherit" type="inherit" xstyle={styles.waitNameText}>
          {name}
        </Text>
      </HStack>
      {clock}
    </HStack>
  );
}

const dockFadeIn = stylex.keyframes({
  from: { opacity: 0 },
  to: { opacity: 1 },
});

const styles = stylex.create({
  screen: {
    display: "grid",
    gridTemplateColumns: {
      default: `minmax(0, 1fr) ${matchLayout.railWidth}`,
      [pageLayout.uprightPhoneMedia]: "minmax(0, 1fr)",
      [pageLayout.sidewaysPhoneMedia]: `minmax(0, 1fr) ${matchLayout.sidewaysColumn}`,
    },
    gridTemplateRows: {
      default: `${matchLayout.stripHeight} minmax(0, 1fr) ${matchLayout.footHeight}`,
      [pageLayout.uprightPhoneMedia]: "auto auto minmax(0, 1fr) auto auto",
      [pageLayout.sidewaysPhoneMedia]: "auto minmax(0, 1fr) auto auto",
      [pageLayout.sidewaysWidePhoneMedia]: `${matchLayout.stripHeightSideways} minmax(0, 1fr) ${matchLayout.footHeightSideways}`,
    },
    gridTemplateAreas: {
      default: '"strip rail" "table rail" "foot rail"',
      [pageLayout.uprightPhoneMedia]: '"turnline" "armies" "table" "tilerow" "dock"',
      [pageLayout.sidewaysPhoneMedia]:
        '"table turnline" "table armies" "table tilerow" "dock dock"',
      [pageLayout.sidewaysWidePhoneMedia]: '"table strip" "table rail" "foot foot"',
    },
    blockSize: {
      default: `calc(100dvh - ${pageLayout.topBarHeight} - ${INSET_TOP} - ${INSET_BOTTOM})`,
      [pageLayout.phoneMedia]: `calc(100dvh - ${INSET_TOP})`,
    },
    marginBlockEnd: {
      default: 0,
      [pageLayout.phoneMedia]: `calc(-1 * ${INSET_BOTTOM})`,
    },
    // Upright, the rows about the board stand over each other, and a window
    // too short for them scrolls. No other layout may outgrow the window: a
    // finger on the board pans it, so End turn past the fold is out of reach.
    minBlockSize: {
      default: null,
      [pageLayout.uprightPhoneMedia]: matchLayout.screenMinHeightPhone,
    },
    inlineSize: "100%",
    // A phone in landscape gets this grid; keep it clear of the notch and corners.
    paddingInline: "env(safe-area-inset-left) env(safe-area-inset-right)",
    overflow: "hidden",
    backgroundColor: awbrnVars.ink950,
    color: awbrnVars.textOnInk,
  },
  noFoot: {
    gridTemplateRows: {
      default: `${matchLayout.stripHeight} minmax(0, 1fr)`,
      [pageLayout.uprightPhoneMedia]: "auto auto minmax(0, 1fr) auto auto",
      [pageLayout.sidewaysPhoneMedia]: "auto minmax(0, 1fr) auto auto",
      [pageLayout.sidewaysWidePhoneMedia]: `${matchLayout.stripHeightSideways} minmax(0, 1fr)`,
    },
    gridTemplateAreas: {
      default: '"strip rail" "table rail"',
      [pageLayout.uprightPhoneMedia]: '"turnline" "armies" "table" "tilerow" "dock"',
      [pageLayout.sidewaysPhoneMedia]:
        '"table turnline" "table armies" "table tilerow" "dock dock"',
      [pageLayout.sidewaysWidePhoneMedia]: '"table strip" "table rail"',
    },
  },
  // Out of the shell, nothing around the screen pads its insets; the screen
  // does. A phone's dock pads the bottom one itself.
  fullscreen: {
    blockSize: "100dvh",
    // Nothing scrolls round a full screen.
    minBlockSize: 0,
    marginBlockEnd: 0,
    paddingBlockStart: INSET_TOP,
    paddingBlockEnd: { default: INSET_BOTTOM, [pageLayout.phoneMedia]: 0 },
  },
  immersive: {
    position: "fixed",
    inset: 0,
    zIndex: 100,
  },
  strip: {
    gridArea: "strip",
    display: {
      default: "block",
      [pageLayout.phoneMedia]: "none",
    },
    minInlineSize: 0,
    borderInlineEndColor: awbrnVars.ink800,
    borderInlineEndStyle: "solid",
    borderInlineEndWidth: borderVars["--border-width"],
    // The ring on arrival (`arrivalFocusProps`) is drawn inside the screen.
    outlineOffset: "-2px",
  },
  turnLine: {
    gridArea: "turnline",
    display: {
      default: "none",
      [pageLayout.phoneMedia]: "block",
    },
    outlineOffset: "-2px",
    backgroundColor: awbrnVars.ink900,
  },
  phoneArmies: {
    gridArea: "armies",
    display: {
      default: "none",
      [pageLayout.phoneMedia]: "block",
    },
    minInlineSize: 0,
    // On its side the armies take what the rows about them leave, and scroll.
    minBlockSize: 0,
    overflowY: { default: "visible", [pageLayout.sidewaysPhoneMedia]: "auto" },
    overscrollBehavior: "contain",
  },
  table: {
    gridArea: "table",
    position: "relative",
    display: "grid",
    minBlockSize: 0,
    minInlineSize: 0,
    borderInlineEndColor: awbrnVars.ink800,
    borderInlineEndStyle: "solid",
    borderInlineEndWidth: {
      default: borderVars["--border-width"],
      [pageLayout.phoneMedia]: 0,
    },
  },
  tileRow: {
    gridArea: "tilerow",
    display: {
      default: "none",
      [pageLayout.phoneMedia]: "block",
    },
    minInlineSize: 0,
  },
  foot: {
    gridArea: "foot",
    display: {
      default: "block",
      [pageLayout.phoneMedia]: "none",
    },
    minInlineSize: 0,
    borderInlineEndColor: awbrnVars.ink800,
    borderInlineEndStyle: "solid",
    borderInlineEndWidth: borderVars["--border-width"],
  },
  // Spans the tile row and the dock without sizing them.
  ordersArea: {
    gridRow: "tilerow-start / dock-end",
    gridColumn: "1 / -1",
    display: {
      default: "none",
      [pageLayout.phoneMedia]: "block",
    },
    position: "relative",
    zIndex: 3,
    contain: "size",
  },
  orders: {
    position: "absolute",
    insetInline: 0,
    insetBlockEnd: 0,
    minBlockSize: "100%",
    // A transport's unload rows can outgrow a phone held sideways; they scroll
    // rather than rise off the screen.
    maxBlockSize: "70dvh",
    overflowY: "auto",
    overscrollBehavior: "contain",
  },
  dock: {
    gridArea: "dock",
    display: {
      default: "none",
      [pageLayout.uprightPhoneMedia]: "block",
      // What stands over the dock upright (a replay's viewpoint) stands
      // beside it, so the board keeps the height.
      [pageLayout.sidewaysPhoneMedia]: "flex",
    },
    minInlineSize: 0,
  },
  rail: {
    gridArea: "rail",
    display: {
      default: "flex",
      [pageLayout.phoneMedia]: "none",
    },
    flexDirection: "column",
    minBlockSize: 0,
    backgroundColor: awbrnVars.ink900,
  },
  railScroll: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minBlockSize: 0,
    overflowY: "auto",
    overscrollBehavior: "contain",
    scrollbarColor: `${awbrnVars.ink700} transparent`,
    scrollbarWidth: "thin",
  },
  railFoot: {
    paddingBlock: {
      default: `${awbrnVars.spacing3_5} ${spacingVars["--spacing-4"]}`,
      [pageLayout.sidewaysWidePhoneMedia]: spacingVars["--spacing-1-5"],
    },
    paddingInline: spacingVars["--spacing-4"],
    borderBlockStartColor: awbrnVars.ink800,
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: borderVars["--border-width"],
    backgroundColor: awbrnVars.ink900,
  },
  turnStrip: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: spacingVars["--spacing-4"],
    blockSize: "100%",
    paddingBlock: {
      default: spacingVars["--spacing-3"],
      // Clear of the airmail band along its top.
      [pageLayout.sidewaysWidePhoneMedia]: `${spacingVars["--spacing-1-5"]} 0`,
    },
    paddingInlineStart: spacingVars["--spacing-4"],
    paddingInlineEnd: {
      default: spacingVars["--spacing-5"],
      [pageLayout.sidewaysWidePhoneMedia]: spacingVars["--spacing-3"],
    },
    backgroundColor: awbrnVars.ink900,
    borderBlockEndColor: awbrnVars.ink800,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: borderVars["--border-width"],
  },
  postmarkGroup: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    gap: awbrnVars.spacing2_5,
    flexShrink: 0,
  },
  stripPostmark: {
    inlineSize: {
      default: matchLayout.stripPostmark,
      [pageLayout.sidewaysWidePhoneMedia]: matchLayout.stripPostmarkSideways,
    },
    blockSize: {
      default: matchLayout.stripPostmark,
      [pageLayout.sidewaysWidePhoneMedia]: matchLayout.stripPostmarkSideways,
    },
  },
  cancel: {
    display: { default: null, [pageLayout.sidewaysWidePhoneMedia]: "none" },
    inlineSize: matchLayout.cancelWidth,
    blockSize: matchLayout.cancelHeight,
    color: awbrnVars.violetOnInk,
    opacity: 0.85,
  },
  who: {
    display: "flex",
    flexDirection: "column",
    gap: spacingVars["--spacing-0-5"],
    minInlineSize: 0,
  },
  title: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: awbrnVars.textOnInkStrong,
    fontStretch: "62%",
    fontWeight: 820,
    lineHeight: 1,
    wordSpacing: "0.12em",
  },
  stripTitle: {
    margin: 0,
    fontSize: {
      default: matchType.stripTitle,
      [pageLayout.sidewaysWidePhoneMedia]: matchType.lineTitle,
    },
  },
  // One line, which the match's name gives way on: the strip has no height
  // for a second, which would push the title out of it.
  sub: {
    display: "flex",
    alignItems: "center",
    gap: awbrnVars.spacing2_5,
    minInlineSize: 0,
    // The connection dot's halo ends the line.
    paddingInlineEnd: spacingVars["--spacing-1"],
    overflow: "hidden",
    whiteSpace: "nowrap",
    color: awbrnVars.textOnInkSecondary,
    fontSize: matchType.detail,
  },
  stripEnd: {
    display: "flex",
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
    flexShrink: 0,
    marginInlineStart: "auto",
  },
  stripClock: {
    display: "inline-flex",
    marginInlineEnd: spacingVars["--spacing-2"],
  },
  clockUnderNotice: {
    display: { default: "inline-flex", [pageLayout.sidewaysWidePhoneMedia]: "none" },
  },
  clock: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
  },
  clockFigure: {
    color: awbrnVars.textOnInkStrong,
    fontSize: matchType.clock,
    fontWeight: 600,
    letterSpacing: "-0.02em",
  },
  clockLow: {
    color: awbrnVars.warnFill,
  },
  iconKey: {
    inlineSize: matchLayout.target,
    minInlineSize: matchLayout.target,
    blockSize: matchLayout.target,
    paddingInline: 0,
  },
  dot: {
    display: "inline-block",
    flexShrink: 0,
    inlineSize: matchLayout.dot,
    blockSize: matchLayout.dot,
    borderRadius: "50%",
  },
  dotLive: {
    backgroundColor: awbrnVars.okOnInk,
    boxShadow: `0 0 0 ${spacingVars["--spacing-1"]} color-mix(in srgb, ${awbrnVars.okOnInk} 18%, transparent)`,
  },
  dotWarn: {
    backgroundColor: awbrnVars.warnFill,
  },
  dotQuiet: {
    backgroundColor: awbrnVars.textOnInkSecondary,
  },
  /** Said by the dock on a phone; kept for assistive tech there. */
  connectionWord: {
    position: {
      default: "static",
      [pageLayout.phoneMedia]: "absolute",
    },
    inlineSize: {
      default: "auto",
      [pageLayout.phoneMedia]: "1px",
    },
    blockSize: {
      default: "auto",
      [pageLayout.phoneMedia]: "1px",
    },
    overflow: {
      default: "visible",
      [pageLayout.phoneMedia]: "hidden",
    },
    clipPath: {
      default: "none",
      [pageLayout.phoneMedia]: "inset(50%)",
    },
    whiteSpace: "nowrap",
  },
  connection: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-1-5"],
    fontWeight: 650,
  },
  quiet: {
    color: awbrnVars.textOnInkSecondary,
  },
  warn: {
    color: awbrnVars.warnFill,
  },
  watching: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-1-5"],
    blockSize: matchLayout.tagHeight,
    paddingInline: spacingVars["--spacing-2"],
    borderRadius: radiusVars["--radius-inner"],
    boxShadow: `inset 0 0 0 1px ${awbrnVars.ink600}`,
    color: awbrnVars.textOnInk,
    fontSize: matchType.label,
    fontWeight: 700,
  },
  turnLineBar: {
    display: "flex",
    alignItems: "center",
    gap: awbrnVars.spacing2_5,
    minBlockSize: matchLayout.footHeight,
    paddingBlock: spacingVars["--spacing-1-5"],
    paddingInlineStart: spacingVars["--spacing-2"],
    paddingInlineEnd: spacingVars["--spacing-3"],
    borderBlockEndColor: awbrnVars.ink800,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: borderVars["--border-width"],
  },
  lineWho: {
    flexGrow: 1,
  },
  lineTitle: {
    margin: 0,
    fontSize: matchType.lineTitle,
  },
  lineTitleDim: {
    color: awbrnVars.textOnInkSecondary,
  },
  lineSub: {
    display: "flex",
    alignItems: "center",
    gap: spacingVars["--spacing-1-5"],
    minInlineSize: 0,
    overflow: "hidden",
    whiteSpace: "nowrap",
    color: awbrnVars.textOnInkSecondary,
    fontSize: matchType.figure,
  },
  lineKeys: {
    display: "inline-flex",
    gap: spacingVars["--spacing-1-5"],
    flexShrink: 0,
  },
  notice: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: awbrnVars.spacing2_5,
    paddingBlock: awbrnVars.spacing2_5,
    paddingInline: awbrnVars.spacing3_5,
    borderBlockEndColor: awbrnVars.ink800,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: borderVars["--border-width"],
    backgroundColor: awbrnVars.ink950,
    boxShadow: `inset 3px 0 0 ${awbrnVars.danger}`,
    color: awbrnVars.textOnInkSecondary,
    fontSize: matchType.note,
    lineHeight: 1.35,
  },
  noticeInfo: {
    boxShadow: `inset 3px 0 0 ${awbrnVars.blueOnInk}`,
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
    flexGrow: 1,
    paddingBlockStart: {
      default: awbrnVars.spacing2_5,
      [pageLayout.sidewaysPhoneMedia]: spacingVars["--spacing-1-5"],
    },
    paddingInline: spacingVars["--spacing-3"],
    paddingBlockEnd: {
      default: `calc(${spacingVars["--spacing-3"]} + ${INSET_BOTTOM})`,
      [pageLayout.sidewaysPhoneMedia]: `calc(${spacingVars["--spacing-1-5"]} + ${INSET_BOTTOM})`,
    },
    backgroundColor: awbrnVars.ink900,
    borderBlockStartColor: awbrnVars.ink800,
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: borderVars["--border-width"],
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
    blockSize: matchLayout.dockKeyHeight,
  },
  dockKey: {
    flexShrink: 0,
    inlineSize: matchLayout.rowHeight,
    minInlineSize: matchLayout.dockKeyWidth,
    blockSize: matchLayout.dockKeyHeight,
    paddingInline: 0,
  },
  dockGlyph: {
    width: matchLayout.dockGlyph,
    height: matchLayout.dockGlyph,
  },
  waitCell: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: spacingVars["--spacing-2"],
    flexGrow: 1,
    minInlineSize: 0,
    blockSize: matchLayout.dockKeyHeight,
    paddingInline: awbrnVars.spacing3_5,
    borderRadius: radiusVars["--radius-element"],
    backgroundColor: awbrnVars.ink950,
    boxShadow: `inset 0 0 0 1px ${awbrnVars.ink700}`,
    fontSize: matchType.detail,
  },
  waitName: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
    minInlineSize: 0,
    color: awbrnVars.textOnInk,
    fontWeight: 650,
  },
  waitNameText: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
});
