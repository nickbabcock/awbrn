import { BottomSheet } from "#/ui/BottomSheet.tsx";
import { Popover } from "#/ui/Popover.tsx";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { authKeys } from "#/auth/auth.keys.ts";
import { forgetViewerQueries } from "#/auth/forget_viewer.ts";
import { viewerActor } from "#/auth/actor.ts";
import { authClient } from "#/auth/client.ts";
import type { ClientSession } from "#/auth/session.ts";
import { mayOpenModerationConsole } from "#/moderation/console_access.ts";
import { pushKeys } from "#/players/players.keys.ts";
import { PushToggle } from "#/players/components/PushToggle.tsx";
import { Button } from "#/ui/Button.tsx";
import { IconChevronDown, IconFlag, IconPerson } from "#/ui/icons.tsx";
import { useCompactTouch } from "#/ui/useCompactTouch.ts";
import { css } from "#styled/css";

export function AccountMenu({ session }: { session: ClientSession }) {
  const navigate = useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const [isOpen, setIsOpen] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const name = session.user.name;
  const isCompactTouch = useCompactTouch();

  async function handleSignOut() {
    if (isSigningOut) return;
    setIsSigningOut(true);
    setSignOutError(null);

    try {
      // Before the session ends, because the site only forgets a browser for
      // the player it belongs to.
      await releasePushForSignOut();

      const result = await authClient.signOut();
      if (result.error) {
        // Still signed in, with this browser's turn alerts now off.
        void queryClient.invalidateQueries({ queryKey: pushKeys.subscription() });
        setSignOutError(result.error.message ?? "Sign out failed");
        return;
      }

      forgetViewerQueries(queryClient);
      await queryClient.invalidateQueries({ queryKey: authKeys.all });
      setIsOpen(false);
      // Drop loads cached while signed in, but do not reload this page: a
      // members-only page would redirect to /auth and show the form first.
      router.clearCache();
      await navigate({ to: "/" });
    } catch (error) {
      setSignOutError(error instanceof Error ? error.message : "Sign out failed");
    } finally {
      setIsSigningOut(false);
    }
  }

  const menu = (
    <div className={css(styles.menu)}>
      <h4 className={css(styles.oneLine)}>{name}</h4>
      <Link
        onClick={() => setIsOpen(false)}
        params={{ playerId: session.user.id }}
        to="/players/$playerId"
        className={css(styles.item)}
      >
        <IconPerson size={16} className={css(styles.itemIcon)} />
        Profile
      </Link>
      {/* Staff only. The console checks the role again, on the server. */}
      {mayOpenModerationConsole(viewerActor(session)) ? (
        <Link onClick={() => setIsOpen(false)} to="/moderation" className={css(styles.item)}>
          <IconFlag size={16} className={css(styles.itemIcon)} />
          Moderation
        </Link>
      ) : null}
      <PushToggle isSignedIn />
      <hr />
      {signOutError ? (
        <span className={css({ textStyle: "supporting", color: "danger" })} role="alert">
          {signOutError}
        </span>
      ) : null}
      <Button
        clickAction={handleSignOut}
        isLoading={isSigningOut}
        label="Sign out"
        variant="secondary"
        width="100%"
      />
    </div>
  );

  const trigger = (
    <button
      aria-expanded={isCompactTouch ? isOpen : undefined}
      aria-haspopup="dialog"
      aria-label={`Account: ${name}`}
      onClick={isCompactTouch ? () => setIsOpen(true) : undefined}
      type="button"
      className={css(styles.key)}
    >
      <span aria-hidden="true" className={css(styles.avatar)}>
        {initialOf(name)}
      </span>
      <span aria-hidden="true" className={css(styles.oneLine, styles.keyName, styles.wideOnly)}>
        {name}
      </span>
      <IconChevronDown size={16} className={css(styles.chevron, styles.wideOnly)} />
    </button>
  );

  if (isCompactTouch) {
    return (
      <>
        {trigger}
        <BottomSheet isOpen={isOpen} label="Account" onOpenChange={setIsOpen}>
          <div className={css({ minBlockSize: "0", padding: "4", overflowY: "auto" })}>{menu}</div>
        </BottomSheet>
      </>
    );
  }

  return (
    <Popover
      align="end"
      content={menu}
      css={{ padding: "4" }}
      isOpen={isOpen}
      label="Account"
      onOpenChange={setIsOpen}
      width={260}
    >
      {trigger}
    </Popover>
  );
}

function initialOf(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? "?";
}

/**
 * Stop this browser's turn alerts ahead of a sign-out, without ever being the
 * reason the sign-out fails.
 */
async function releasePushForSignOut(): Promise<void> {
  try {
    const { releasePushOnSignOut } = await import("#/players/push_subscription.ts");
    await releasePushOnSignOut();
  } catch (error) {
    console.warn("Could not stop turn alerts before signing out:", error);
  }
}

const styles = {
  key: css.raw({
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    minBlockSize: "44px",
    minInlineSize: "44px",
    paddingInline: "1",
    borderStyle: "none",
    backgroundColor: { base: "transparent", _hover: "ink.850", _active: "ink.850" },
    color: "text.body",
    fontSize: "14",
    fontWeight: "600",
    cursor: "pointer",
    transitionProperty: "background-color",
    transitionDuration: { base: "90ms", _reducedMotion: "0s" },
    transitionTimingFunction: "step",
  }),
  avatar: css.raw({
    display: "inline-grid",
    placeItems: "center",
    inlineSize: "32px",
    blockSize: "32px",
    borderRadius: "50%",
    borderColor: "ink.600",
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: "ink.700",
    color: "text",
    fontSize: "13",
    fontWeight: "700",
  }),
  chevron: css.raw({ color: "text.secondary" }),
  // Below the rail width the key is the 44px initial alone, so the top bar
  // fits a tablet.
  wideOnly: css.raw({ display: { _belowRail: "none" } }),
  menu: css.raw({ display: "flex", flexDirection: "column", gap: "3", minInlineSize: "0" }),
  // Laid out like the Turn alerts row beneath it.
  item: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    minBlockSize: "44px",
    marginInline: "[calc(-1 * {spacing.2})]",
    paddingInline: "2",
    backgroundColor: { base: "transparent", _hover: "paper", _active: "paper" },
    color: "text",
    fontWeight: "650",
    textDecoration: "none",
    outlineColor: "mark",
    outlineOffset: "calc(-1 * 2px)",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  itemIcon: css.raw({ color: "text.secondary" }),
  oneLine: css.raw({ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }),
  keyName: css.raw({ maxInlineSize: "160px" }),
};
