// Rectangles are fractions of the page: {x, y, w, h}, origin top-left, 0..1.
// A page can be turned: `turn` is 0/90/180/270 clockwise, as the reader sees it.

// Where a rectangle drawn on the raw page ends up after turning the page.
export function rotateRect(r, turn) {
  switch (turn) {
    case 90:  return { x: 1 - r.y - r.h, y: r.x, w: r.h, h: r.w };
    case 180: return { x: 1 - r.x - r.w, y: 1 - r.y - r.h, w: r.w, h: r.h };
    case 270: return { x: r.y, y: 1 - r.x - r.w, w: r.h, h: r.w };
    default:  return { ...r };
  }
}
// The reverse: from what the user sees back to the raw page.
export const unrotateRect = (s, turn) => rotateRect(s, (360 - turn) % 360);

// pdf-lib turns an image counter-clockwise around its bottom-left corner, in PDF
// coordinates (origin bottom-left). Pick that corner, width and height so the
// turned image exactly fills rectangle r inside the page box.
export function imagePlacement(r, angle, box) {
  const x = box.x + r.x * box.width, y = box.y + (1 - r.y - r.h) * box.height;
  const W = r.w * box.width, H = r.h * box.height;
  switch (angle) {
    case 90:  return { x: x + W, y,        width: H, height: W };
    case 180: return { x: x + W, y: y + H, width: W, height: H };
    case 270: return { x,        y: y + H, width: H, height: W };
    default:  return { x, y, width: W, height: H };
  }
}
