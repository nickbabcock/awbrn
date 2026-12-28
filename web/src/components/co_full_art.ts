/** Each commander's full-body picture, a file of its own that loads where it is drawn. */
const urls = import.meta.glob<string>("../../../assets/textures/co_full/*.png", {
  eager: true,
  import: "default",
  query: "?url",
});

export interface CoFullArt {
  url: string;
  width: number;
  height: number;
  /** The middle of the face, across, and the top of the head, down. */
  head: { x: number; y: number };
}

/**
 * Where each picture's head is, by hand: the poses put it anywhere from the
 * top of the picture to a third of the way down.
 */
const HEADS: Record<string, readonly [x: number, y: number]> = {
  adder: [60, 10],
  andy: [64, 26],
  colin: [74, 86],
  drake: [76, 64],
  eagle: [76, 16],
  flak: [35, 6],
  grimm: [78, 38],
  grit: [70, 20],
  hachi: [72, 18],
  hawke: [57, 2],
  jake: [58, 12],
  javier: [76, 26],
  jess: [60, 2],
  jugger: [56, 100],
  kanbei: [57, 14],
  kindle: [67, 10],
  koal: [74, 54],
  lash: [64, 40],
  max: [42, 0],
  nell: [63, 4],
  olaf: [61, 54],
  rachel: [64, 16],
  sami: [52, 10],
  sasha: [54, 48],
  sensei: [58, 54],
  sonja: [62, 48],
  sturm: [64, 0],
  "von-bolt": [84, 105],
};

/** The picture of the commander `coKey` names, or null for one that has none. */
export function getCoFullArt(coKey: string | null | undefined): CoFullArt | null {
  const head = coKey ? HEADS[coKey] : undefined;
  const url = urls[`../../../assets/textures/co_full/${coKey}.png`];
  if (head === undefined || url === undefined) return null;
  // Every picture is one size but Sturm's.
  const [width, height] = coKey === "sturm" ? [130, 161] : [144, 320];
  return { url, width, height, head: { x: head[0], y: head[1] } };
}

/**
 * How tall a commander stands at twice the picture's size, from the top of the
 * head to the feet, which are at the foot of every picture.
 */
export function standingHeight(coKey: string | null | undefined): number {
  const art = getCoFullArt(coKey);
  return art === null ? 0 : (art.height - art.head.y) * 2;
}
