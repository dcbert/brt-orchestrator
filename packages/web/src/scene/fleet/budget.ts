// The scene draws its full picture only while it reaches this many frames per second.
export const BUDGET_FPS = 30;
// A browser that limits itself to 30 frames per second (energy saver) measures a little less than 30.
const TOLERANCE = 0.95;
const WARM_UP_MS = 1000;
const WINDOW_MS = 2000;
// No frame for this long is a pause (a hidden tab), not a slow scene.
const PAUSE_MS = 3000;
const RETRY_MS = 30_000;
// The full form held this long: the device is fast enough again, and the next failure starts with the short wait.
const HELD_MS = 60_000;
const RETRY_MAX_MS = 10 * 60_000;

/**
 * Says from the time of each frame whether the scene must be drawn in its simple form. The simple form is faster, so
 * its own frame rate cannot say that the full one fits: after a while the full form is tried again, and each time it
 * fails the wait doubles.
 */
export class FrameBudget {
  simple = false;
  private start: number | null = null;
  private last = Number.POSITIVE_INFINITY;
  private frames = 0;
  private until = 0;
  private wait = RETRY_MS;
  private held = 0;

  // The drawing started again or changed: what was counted says nothing.
  reset() {
    this.start = null;
  }

  frame(now: number): boolean {
    if (now - this.last >= PAUSE_MS) this.reset();
    this.last = now;
    if (this.start === null) {
      this.start = now + WARM_UP_MS;
      this.frames = 0;
    }
    if (this.simple) {
      if (now >= this.until) {
        this.simple = false;
        this.reset();
      }
      return this.simple;
    }
    if (now < this.start) return false;
    this.frames++;
    const time = now - this.start;
    if (time < WINDOW_MS) return false;
    if (((this.frames - 1) * 1000) / time < BUDGET_FPS * TOLERANCE) {
      this.simple = true;
      this.until = now + this.wait;
      this.wait = Math.min(RETRY_MAX_MS, this.wait * 2);
      this.held = 0;
    } else {
      this.held += time;
      if (this.held >= HELD_MS) this.wait = RETRY_MS;
    }
    this.start = now;
    this.frames = 1;
    return this.simple;
  }
}
