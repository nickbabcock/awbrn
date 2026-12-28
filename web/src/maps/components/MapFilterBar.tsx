/**
 * Search and filters over a set of maps. The filters open in a popover, or a
 * bottom sheet on a compact touch screen. Each press narrows the set at once,
 * so the sheet's last key only closes it on the result it already counts.
 */

import { Popover } from "#/ui/Popover.tsx";
import { TextInput } from "#/ui/TextInput.tsx";
import { useState } from "react";
import { MAP_RANK_FILTERS } from "#/maps/map_taxonomy.ts";
import {
  MAP_PLAYER_COUNT_FILTER_LABELS,
  MAP_PLAYER_COUNT_FILTERS,
  MAP_RANK_FILTER_LABELS,
  MAP_TAG_LABELS,
  MAP_TAGS,
  type MapCatalogFilter,
} from "#/maps/schemas.ts";
import { Button } from "#/ui/Button.tsx";
import { Chip, ChipGroup } from "#/ui/Chip.tsx";
import { IconFilter } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { useCompactTouch } from "#/ui/useCompactTouch.ts";
import { css } from "#styled/css";

type Filters = Required<MapCatalogFilter>;

const NO_FILTERS: Filters = { playerCounts: [], ranks: [], tags: [] };

export function MapFilterBar({
  filterCount,
  filters,
  onFiltersChange,
  onSearchChange,
  search,
  summary,
}: {
  filterCount: number;
  filters: Filters;
  onFiltersChange: (filters: Filters) => void;
  onSearchChange: (search: string) => void;
  search: string;
  /** The result count (`8 maps`), on the key that shows them; `useMapBoardSummary` announces it. */
  summary: string;
}) {
  return (
    <div className={css(styles.bar)}>
      <TextInput
        css={styles.search}
        enterKeyHint="search"
        autoCorrect="off"
        isLabelHidden
        label="Search the map catalog"
        onChange={onSearchChange}
        placeholder="Map name or author"
        type="search"
        value={search}
      />
      <FiltersKey
        filterCount={filterCount}
        filters={filters}
        onFiltersChange={onFiltersChange}
        summary={summary}
      />
    </div>
  );
}

function FiltersKey({
  filterCount,
  filters,
  onFiltersChange,
  summary,
}: {
  filterCount: number;
  filters: Filters;
  onFiltersChange: (filters: Filters) => void;
  summary: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const isCompactTouch = useCompactTouch();
  const isOn = filterCount > 0;

  const key = (
    <Button
      endContent={isOn ? <span className={css(styles.count)}>{filterCount}</span> : undefined}
      icon={<IconFilter />}
      label={isOn ? `Filters, ${filterCount} on` : "Filters"}
      onClick={isCompactTouch ? () => setIsOpen(true) : undefined}
      variant="secondary"
      css={styles.key}
    >
      Filters
    </Button>
  );

  const groups = <FilterGroups filters={filters} onFiltersChange={onFiltersChange} />;
  const clear = isOn ? (
    <Button label="Clear" onClick={() => onFiltersChange(NO_FILTERS)} size="sm" variant="ghost" />
  ) : null;

  if (isCompactTouch) {
    return (
      <>
        {key}
        <ModalSheet
          footer={
            <>
              {clear}
              <Button
                label={summary ? `Show ${summary}` : "Show maps"}
                onClick={() => setIsOpen(false)}
                size="lg"
                variant="secondary"
                css={styles.show}
              />
            </>
          }
          isOpen={isOpen}
          onOpenChange={setIsOpen}
          title="Filters"
        >
          <div className={css(styles.sheetBody)}>{groups}</div>
        </ModalSheet>
      </>
    );
  }

  return (
    <Popover
      content={
        <div className={css(styles.popover)}>
          {groups}
          {clear ? <div className={css(styles.popoverFoot)}>{clear}</div> : null}
        </div>
      }
      isOpen={isOpen}
      label="Filters"
      onOpenChange={setIsOpen}
      width={380}
    >
      {key}
    </Popover>
  );
}

function FilterGroups({
  filters,
  onFiltersChange,
}: {
  filters: Filters;
  onFiltersChange: (filters: Filters) => void;
}) {
  return (
    <div className={css(styles.groups)}>
      <ChipRow
        label="Armies"
        labels={MAP_PLAYER_COUNT_FILTER_LABELS}
        onChange={(playerCounts) => onFiltersChange({ ...filters, playerCounts })}
        options={MAP_PLAYER_COUNT_FILTERS}
        value={filters.playerCounts}
      />
      <ChipRow
        label="Plays as"
        labels={MAP_TAG_LABELS}
        onChange={(tags) => onFiltersChange({ ...filters, tags })}
        options={MAP_TAGS}
        value={filters.tags}
      />
      <ChipRow
        label="Rank"
        labels={MAP_RANK_FILTER_LABELS}
        onChange={(ranks) => onFiltersChange({ ...filters, ranks })}
        options={MAP_RANK_FILTERS}
        value={filters.ranks}
      />
    </div>
  );
}

/**
 * One question and its answers. Pressing nothing means every answer, so no
 * group carries an "any" chip: the group at rest already is it.
 */
function ChipRow<T extends string>({
  label,
  labels,
  onChange,
  options,
  value,
}: {
  label: string;
  labels: Record<T, string>;
  onChange: (value: T[]) => void;
  options: readonly T[];
  value: readonly T[];
}) {
  return (
    <ChipGroup label={label}>
      {options.map((option) => (
        <Chip
          isPressed={value.includes(option)}
          key={option}
          label={labels[option]}
          onPressedChange={(isPressed) =>
            onChange(options.filter((item) => (item === option ? isPressed : value.includes(item))))
          }
        />
      ))}
    </ChipGroup>
  );
}

const styles = {
  bar: css.raw({ display: "flex", alignItems: "center", gap: "2", minInlineSize: "0" }),
  search: css.raw({
    flexGrow: "1",
    flexShrink: "1",
    flexBasis: { base: "420px", _phone: "0%" },
    maxInlineSize: { base: "420px", _phone: "none" },
    minInlineSize: "0",
  }),
  key: css.raw({ flexShrink: "0", minBlockSize: "44px" }),
  count: css.raw({
    paddingInline: "2",
    backgroundColor: "rule",
    color: "text.secondary",
    fontSize: "11.5",
    fontWeight: "700",
    lineHeight: "20px",
  }),
  groups: css.raw({ display: "grid", gap: "4.5" }),
  popover: css.raw({ display: "grid", gap: "4" }),
  popoverFoot: css.raw({
    display: "flex",
    justifyContent: "flex-end",
    paddingBlockStart: "3",
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
  }),
  sheetBody: css.raw({ display: "block", padding: "4" }),
  show: css.raw({ flexGrow: "1" }),
};
