// The way of the half cent from the sum, along the band and around the curve to the line. While nobody has chosen, the
// scrollbar moves it; the first choice sends it on its way at once.
export const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export interface Flight {
  go(): void;
  stop(): void;
}

const MS = 1300;
const STEPS = 48;
// The part of the way that is the fall from the sum to the band.
const FALL = 0.24;

interface Way {
  tile: Keyframe[];
  band: Keyframe[];
  // The scroll position at which the half cent reaches the middle of the screen, where the line keeps it.
  end: number;
}

export function flight(tile: HTMLElement, turn: HTMLElement, band: HTMLElement, onFlying: (on: boolean) => void): Flight {
  let running: Animation[] = [];
  let flying = false;
  let gone = false;

  const clear = () => {
    for (const a of running) a.cancel();
    running = [];
  };

  // From `from` (0: in the sum) to the line. All positions are read without a running animation.
  function way(from: number): Way {
    // Its place, not the tile itself: that can be in the middle of a small movement of its own.
    const at = (tile.parentElement ?? tile).getBoundingClientRect();
    const box = band.getBoundingClientRect();
    const thick = Number.parseFloat(getComputedStyle(band).borderTopWidth);
    const token = document.querySelector<HTMLElement>(".ld .tok")?.offsetWidth ?? thick;
    const start = { x: at.left + at.width / 2, y: at.top + at.height / 2 };
    const rail = box.left + thick / 2;
    const level = box.top + thick / 2;
    const radius = thick * 2.5;
    const bottom = turn.getBoundingClientRect().bottom + token / 2;
    const run = document.createElementNS("http://www.w3.org/2000/svg", "path");
    run.setAttribute("d", `M${start.x} ${level}H${rail + radius}A${radius} ${radius} 0 0 0 ${rail} ${level + radius}V${bottom}`);
    const length = run.getTotalLength();
    const small = token / at.width;

    const tiles: Keyframe[] = [];
    const bands: Keyframe[] = [];
    for (let i = 0; i <= STEPS; i++) {
      const p = from + ((1 - from) * i) / STEPS;
      const fallen = Math.min(1, p / FALL);
      const along = p <= FALL ? 0 : (p - FALL) / (1 - FALL);
      const on = run.getPointAtLength(length * along);
      const x = on.x;
      const y = p <= FALL ? start.y + (level - start.y) * fallen * fallen : on.y;
      const scale = 1 + (small - 1) * fallen;
      tiles.push({ offset: i / STEPS, transform: `translate(${x - start.x}px, ${y - start.y}px) scale(${scale})`, visibility: i < STEPS ? "visible" : "hidden" });
      const left = x - box.left;
      const above = Math.max(0, on.y - level);
      bands.push({ offset: i / STEPS, clipPath: `polygon(0 0, 100% 0, 100% 100%, ${left}px 100%, ${left}px ${above}px, 0 ${above}px)` });
    }
    return { tile: tiles, band: bands, end: bottom + scrollY - innerHeight / 2 };
  }

  const canScroll = "ScrollTimeline" in window && CSS.supports("animation-timeline: view()");

  function link() {
    clear();
    if (gone || still() || !canScroll) return;
    const w = way(0);
    // On a very high window the line starts above its middle, and there is nothing to scroll.
    if (w.end < 40) return;
    const timing = { fill: "both", timeline: new ScrollTimeline({ source: document.documentElement }), rangeStart: "0px", rangeEnd: `${w.end}px` } as KeyframeAnimationOptions;
    running = [tile.animate(w.tile, timing), band.animate(w.band, timing)];
  }

  function land() {
    if (!flying) return;
    flying = false;
    onFlying(false);
    clear();
  }

  function go() {
    if (gone) return;
    gone = true;
    clear();
    if (still()) return;
    const w = way(0);
    const from = Math.min(1, Math.max(0, scrollY / w.end));
    if (canScroll && w.end >= 40 && from >= 1) return;
    const rest = canScroll && w.end >= 40 ? way(from) : w;
    flying = true;
    onFlying(true);
    const timing: KeyframeAnimationOptions = { duration: MS, easing: "cubic-bezier(.45, 0, .2, 1)", fill: "both" };
    running = [tile.animate(rest.tile, timing), band.animate(rest.band, timing)];
    running[0]?.finished.then(land, () => {});
  }

  // The places change with the size of the window: a flight ends at once, and the scroll way is measured again.
  let width = innerWidth;
  const resized = () => {
    if (flying) land();
    // The bars of a phone change only the height, many times in one scroll.
    if (innerWidth !== width || !matchMedia("(pointer: coarse)").matches) link();
    width = innerWidth;
  };
  addEventListener("resize", resized);
  document.fonts.ready.then(link, link);

  return {
    go,
    stop() {
      removeEventListener("resize", resized);
      clear();
    },
  };
}
