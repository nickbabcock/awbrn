import { IconInfo } from "#/ui/icons.tsx";
import { Tooltip } from "#/ui/Tooltip.tsx";
import { css } from "#styled/css";

/** A small key that explains what it stands beside. */
export function InfoTip({ content, label }: { content: string; label: string }) {
  return (
    <Tooltip content={content} opensOnPress>
      <button aria-label={label} className={css(info)} type="button">
        <IconInfo size={16} />
      </button>
    </Tooltip>
  );
}

const info = css.raw({
  position: "relative",
  display: "inline-grid",
  placeItems: "center",
  flexShrink: "0",
  inlineSize: "20px",
  blockSize: "20px",
  color: "text.secondary",
  // A target a finger can hit.
  _after: { content: '""', position: "absolute", inset: "-12px", _canHover: { inset: "0" } },
});
