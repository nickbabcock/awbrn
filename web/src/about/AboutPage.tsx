import { Page, PageHeader } from "#/ui/Page.tsx";
import { Sheet, SheetBody } from "#/ui/Sheet.tsx";
import { css } from "#styled/css";

export function AboutPage() {
  return (
    <Page width="narrow">
      <PageHeader title="About" />

      <Sheet>
        <SheetBody css={styles.body}>
          <span className={css({ textStyle: "body", color: "text" })}>
            AWBRN, said auburn, is a browser client for Advance Wars. Join a lobby, start a match on
            any map in the catalog, or let ranked find an opponent. Turns arrive live, and every
            finished match can be read back turn by turn. Replays from AWBW load from a file that
            stays on your device.
          </span>
          <span className={css({ textStyle: "body", color: "text" })}>
            The game runs in a Rust engine compiled to WebAssembly and draws the game&apos;s own
            sprites. Its rules come from AWVM, an executable specification of how Advance Wars
            plays.
          </span>
          <span className={css({ textStyle: "body", color: "text" })}>
            AWBRN is independent and not affiliated with AWBW, Nintendo or Intelligent Systems.
          </span>
        </SheetBody>
      </Sheet>
    </Page>
  );
}

const styles = {
  body: css.raw({ gap: "3", paddingBlockStart: "5" }),
};
