import { Switch } from "#/ui/Switch.tsx";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { IconBell } from "#/ui/icons.tsx";
import { pushConfigFn } from "../players.functions.ts";
import { pushKeys } from "../players.keys.ts";
import { usePushSubscriptionState } from "../player_notifications.ts";
import { css } from "#styled/css";

/**
 * Turn alerts: one switch that lets a player be told about a turn with the
 * site closed. It lives in the account menu and the Match menu.
 *
 * It offers nothing at all unless it can work: a browser without push, a
 * deployment with no signing key, and a player who has refused in the browser
 * itself are each a case where a switch could only fail.
 */
export function PushToggle({ isSignedIn }: { isSignedIn: boolean }) {
  const queryClient = useQueryClient();
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { data: config } = useQuery({
    queryKey: pushKeys.config(),
    queryFn: () => pushConfigFn(),
    enabled: isSignedIn,
    staleTime: Infinity,
  });
  const { data: state } = usePushSubscriptionState(isSignedIn);

  if (!isSignedIn || !config?.publicKey || !state || state.permission === "unsupported") {
    return null;
  }

  const isSubscribed = state.endpoint !== null;

  // A player who refused in the browser cannot be asked again from a page, so
  // the row says where the answer now lives instead of offering a dead switch.
  if (state.permission === "denied" && !isSubscribed) {
    return (
      <div className={css({ display: "flex" }, styles.row)}>
        <span className={css({ display: "flex" }, styles.label)}>
          <IconBell size={16} className={css(styles.icon)} />
          Turn alerts
        </span>
        <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
          Blocked in browser settings
        </span>
      </div>
    );
  }

  async function toggle() {
    setIsBusy(true);
    setError(null);
    try {
      const { disablePush, enablePush } = await import("../push_subscription.ts");
      if (isSubscribed) {
        await disablePush();
      } else {
        await enablePush(config!.publicKey!);
      }
      await queryClient.invalidateQueries({ queryKey: pushKeys.subscription() });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Turn alerts could not change");
    } finally {
      setIsBusy(false);
    }
  }

  return (
    <div className={css(styles.stack)}>
      <div className={css({ display: "flex" }, styles.row)}>
        <span aria-hidden="true" className={css({ display: "flex" }, styles.label)}>
          <IconBell size={16} className={css(styles.icon)} />
          Turn alerts
        </span>
        <Switch
          isLabelHidden
          isBusy={isBusy}
          label="Turn alerts"
          onChange={() => void toggle()}
          value={isSubscribed}
        />
      </div>
      {error ? (
        <span className={css({ textStyle: "supporting", color: "danger" })} role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}

const styles = {
  stack: css.raw({ display: "grid", gap: "1" }),
  row: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "4",
    minBlockSize: "44px",
  }),
  label: css.raw({ display: "inline-flex", alignItems: "center", gap: "2", fontWeight: "650" }),
  icon: css.raw({ color: "text.secondary" }),
};
