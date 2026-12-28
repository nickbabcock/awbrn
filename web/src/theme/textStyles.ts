import { defineTextStyles } from "@pandacss/dev";

// Words are set wide, figures narrow, in the one family.
const wide = { fontStretch: "125%", letterSpacing: "-0.025em" };

// Named, for a heading of another level that wears the style.
const plain = { fontStretch: "100%", letterSpacing: "0" };

const small = { ...plain, fontSize: "13px", fontWeight: "750", lineHeight: "1.2" };

export const textStyles = defineTextStyles({
  h1: {
    value: {
      ...wide,
      fontSize: { base: "40px", _phone: "28px" },
      fontWeight: "900",
      lineHeight: "1",
    },
  },
  h2: {
    value: {
      ...wide,
      fontSize: { base: "20px", _phone: "18px" },
      fontWeight: "900",
      lineHeight: "1.1",
    },
  },
  h3: { value: { ...plain, fontSize: "17px", fontWeight: "700", lineHeight: "1.25" } },
  h4: { value: { ...plain, fontSize: "15px", fontWeight: "700", lineHeight: "1.3" } },
  h5: { value: small },
  body: { value: { fontSize: "15px", fontWeight: "450", lineHeight: "1.5" } },
  label: { value: { fontSize: "14px", fontWeight: "650", lineHeight: "1.3" } },
  supporting: { value: { fontSize: "13px", fontWeight: "400", lineHeight: "1.4" } },
  /** A counted or running number. */
  figure: {
    value: {
      fontStretch: "87.5%",
      fontVariantNumeric: "tabular-nums",
      letterSpacing: "0",
      lineHeight: "1.1",
      whiteSpace: "nowrap",
    },
  },
});
