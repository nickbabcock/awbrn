import type { RestingScale } from "#/matches/components/board_motion.ts";

/**
 * Which scales are news. A scale is said once the camera rests on it, and
 * only when the viewer chose it: a key, a button, a wheel or a pinch. The
 * board also changes scale on its own, to frame its opening, to fit a
 * screen whose pixel density changed, or to give a finger big enough tiles,
 * and none of those is news to the person who did nothing. The engine says
 * which is which.
 */
export class ZoomNews {
  private said: number | null = null;

  /**
   * The camera came to rest, or the board has gone (null): the scale to
   * say, or null when there is nothing to say.
   */
  see(rest: RestingScale | null): number | null {
    if (rest === null) {
      this.said = null;
      return null;
    }
    // The opening scale is not news.
    if (this.said === null) {
      this.said = rest.scale;
      return null;
    }
    if (rest.scale === this.said) return null;
    this.said = rest.scale;
    return rest.scaledBy === "viewer" ? rest.scale : null;
  }
}
