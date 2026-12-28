import { Button } from "#/ui/Button.tsx";
import { Popover } from "#/ui/Popover.tsx";
import { useState } from "react";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { factions, getFactionByCode } from "#/factions.ts";
import { IconChevronDown } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { useCompactTouch } from "#/ui/useCompactTouch.ts";
import { css } from "#styled/css";
import { HStack } from "#styled/jsx";

const PICKER_LOGO_SIZE = 20;
/** Two named armies to a row, so twenty of them stay one glance tall. */
const PICKER_WIDTH = 156 * 2 + 32;

interface FactionCrestProps {
  factionCode: string;
  /** Omit to render the crest as a plain mark rather than a control. */
  onChange?: (factionId: number) => void | Promise<void>;
  isDisabled?: boolean;
  /** What the control does, where the crest beside it does not say so. */
  keyWord?: string;
  size?: number;
}

/**
 * The army's crest, and the way its army is chosen.
 *
 * The mark is the control: a seat shows only its insignia, and clicking it
 * opens the roll of armies. Every army is named there, so this is where the
 * crest is learned and why the surrounding row does not have to repeat it.
 */
export function FactionCrest({
  factionCode,
  isDisabled = false,
  keyWord,
  onChange,
  size = 24,
}: FactionCrestProps) {
  const [isOpen, setIsOpen] = useState(false);
  const isCompactTouch = useCompactTouch();
  const activeFaction = getFactionByCode(factionCode);
  const activeName = activeFaction?.displayName ?? factionCode.toUpperCase();

  if (!onChange) {
    return <FactionLogo factionCode={factionCode} size={size} />;
  }

  // The crest changes at once. The caller writes the choice to the screen first
  // and sends it second, so the picker never waits on the server.
  function choose(factionId: number) {
    setIsOpen(false);
    void onChange?.(factionId);
  }

  const roll = (
    <div aria-label="Army" className={css(styles.grid)} role="group">
      {factions.map((faction) => {
        const isChosen = faction.id === activeFaction?.id;
        return (
          <Button
            aria-pressed={isChosen}
            css={css.raw(styles.item, isChosen && styles.itemChosen)}
            icon={<FactionLogo factionCode={faction.code} isLabelHidden size={PICKER_LOGO_SIZE} />}
            key={faction.id}
            label={faction.displayName}
            onClick={() => choose(faction.id)}
            size="sm"
            variant="ghost"
          />
        );
      })}
    </div>
  );
  // The chevron says the crest opens a list, as the seat selects beside it do.
  const crest = (
    <Button
      endContent={keyWord ? undefined : <IconChevronDown size={12} />}
      isDisabled={isDisabled}
      label={`${activeName}. Choose a different army.`}
      onClick={isCompactTouch ? () => setIsOpen(true) : undefined}
      size="sm"
      variant="secondary"
      css={css.raw(styles.key, keyWord !== undefined && styles.wordKey)}
    >
      <HStack align="center" gap="2" as="span">
        <FactionLogo factionCode={factionCode} isLabelHidden size={size} />
        {keyWord}
      </HStack>
    </Button>
  );

  // A phone gets a titled sheet that hugs the roll; Popover's own sheet is
  // untitled and always tall.
  if (isCompactTouch) {
    return (
      <>
        {crest}
        <ModalSheet isOpen={isOpen} onOpenChange={setIsOpen} title="Army">
          <div className={css(styles.sheetBody)}>{roll}</div>
        </ModalSheet>
      </>
    );
  }

  return (
    <Popover
      content={roll}
      isOpen={isOpen}
      label="Army"
      onOpenChange={setIsOpen}
      width={PICKER_WIDTH}
    >
      {crest}
    </Popover>
  );
}

const styles = {
  key: css.raw({ gap: "1", paddingInline: "1.5" }),
  wordKey: css.raw({ minBlockSize: "44px", paddingInline: "3" }),
  // A two-column roll: the crest teaches the mark, the name identifies it.
  grid: css.raw({ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "1" }),
  // Army names are proper nouns, not commands, so they take the body voice.
  item: css.raw({
    justifyContent: "start",
    fontSize: "13",
    fontWeight: "700",
    color: "text",
  }),
  itemChosen: css.raw({
    backgroundColor: { base: "mark", _hover: "mark", _active: "mark" },
    color: "mark.on",
  }),
  sheetBody: css.raw({ display: "flex", flexDirection: "column", padding: "4" }),
};
