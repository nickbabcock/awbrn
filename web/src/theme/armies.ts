/** Army colors, from AWBW's own faction palette, by faction code. */
const armies: Record<string, { accent: string; on?: string }> = {
  os: { accent: "#ff4f4e" },
  bm: { accent: "#708cfe" },
  ge: { accent: "#61d05a" },
  yc: { accent: "#f0d204" },
  bh: { accent: "#74598a", on: "{colors.white}" },
  rf: { accent: "#c27184" },
  gs: { accent: "#979797" },
  bd: { accent: "#ad7e5f" },
  ab: { accent: "#fec078" },
  js: { accent: "#c4d7b4" },
  ci: { accent: "#2342ba", on: "{colors.white}" },
  pc: { accent: "#ff99cc" },
  tg: { accent: "#6cd9d0" },
  pl: { accent: "#a447d3", on: "{colors.white}" },
  ar: { accent: "#7a9d11" },
  wn: { accent: "#d4bf9f" },
  aa: { accent: "#84dfe8" },
  ne: { accent: "#6e6060", on: "{colors.white}" },
  sc: { accent: "#8cacbc" },
  uw: { accent: "#d47700" },
};

const mix = (percent: number, ground: string) =>
  `color-mix(in oklab, {colors.army.accent} ${percent}%, {colors.${ground}})`;

/** `data-army="os"` on an element makes `army.*` that army's colors on it and in it. */
export const armyCss = Object.fromEntries(
  Object.entries(armies).map(([code, { accent, on = "{colors.ink.900}" }]) => [
    `[data-army=${code}]`,
    {
      "--colors-army-accent": accent,
      "--colors-army-on": on,
      "--colors-army-dark": mix(82, "ink.950"),
      "--colors-army-wash": mix(30, "ink.950"),
      "--colors-army-soft": mix(42, "ink.950"),
      "--colors-army-text": mix(34, "white"),
    },
  ]),
);
