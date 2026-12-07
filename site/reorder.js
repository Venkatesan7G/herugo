// Drag to reorder the items of a list: the page thumbnails. Replaces SortableJS.
// Pointer events, so mouse, pen and touch behave the same. Works for a vertical
// list (desktop) and a horizontal strip (phone), whichever way the list flows.
// On touch, hold a thumbnail for a moment before dragging; a quick swipe scrolls.
//
//   reorderable(list, { onMove(from, to) {}, ignore: "input" })

const START_AFTER = 6;                  // px of movement before a press becomes a drag
const HOLD_MS = 250;                    // touch: hold this long first, so swipes still scroll
const EDGE = 32;                        // px from the list's edge where it scrolls

export function reorderable(list, { onMove, ignore = "input, button" }) {
  let drag = null;

  list.addEventListener("pointerdown", (e) => {
    const item = e.target.closest("li");
    if (e.button > 0 || !item || item.parentElement !== list || e.target.closest(ignore)) return;
    drag = { item, id: e.pointerId, x: e.clientX, y: e.clientY, from: [...list.children].indexOf(item),
             moving: false, armed: e.pointerType !== "touch" };
    if (!drag.armed) drag.timer = setTimeout(() => { if (drag) drag.armed = true; }, HOLD_MS);
  });

  // Once a touch drag is armed, stop the browser from scrolling instead.
  list.addEventListener("touchmove", (e) => { if (drag?.armed) e.preventDefault(); }, { passive: false });

  list.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.moving) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < START_AFTER) return;
      if (!drag.armed) { clearTimeout(drag.timer); drag = null; return; }   // a swipe: let it scroll
      drag.moving = true;
      list.setPointerCapture(e.pointerId);
      drag.item.classList.add("ghost");
    }
    e.preventDefault();
    const box = list.getBoundingClientRect();
    const across = getComputedStyle(list).gridAutoFlow.startsWith("column");   // the phone layout
    const pos = across ? e.clientX : e.clientY;
    const [lo, hi] = across ? [box.left, box.right] : [box.top, box.bottom];
    if (pos < lo + EDGE) list[across ? "scrollLeft" : "scrollTop"] -= 12;
    if (pos > hi - EDGE) list[across ? "scrollLeft" : "scrollTop"] += 12;
    // Put the dragged item before the first item whose middle is past the pointer.
    const before = [...list.children].find((li) => {
      if (li === drag.item) return false;
      const r = li.getBoundingClientRect();
      return across ? e.clientX < r.left + r.width / 2 : e.clientY < r.top + r.height / 2;
    });
    if (before !== drag.item.nextElementSibling) list.insertBefore(drag.item, before ?? null);
  });

  const finish = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { item, from, moving, timer } = drag;
    clearTimeout(timer);
    drag = null;
    if (!moving) return;
    item.classList.remove("ghost");
    // The click that ends a drag isn't a click on the thumbnail. It fires right
    // after pointerup, before any timer, so the guard is removed straight after.
    const swallow = (ev) => ev.stopPropagation();
    list.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => list.removeEventListener("click", swallow, { capture: true }), 0);
    const to = [...list.children].indexOf(item);
    if (to !== from) onMove(from, to);
  };
  list.addEventListener("pointerup", finish);
  list.addEventListener("pointercancel", finish);
}
