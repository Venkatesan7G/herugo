// A drawing pad for signatures: pointer events on a canvas, smoothed strokes.
// Replaces the signature_pad library with the ~50 lines we actually use.
// Works with mouse, pen and touch; pen pressure (when there is any) thickens the line.

export function drawPad(canvas, { color = "#0b2a6f", width = 2.6 } = {}) {
  const ctx = canvas.getContext("2d");
  let empty = true, pts = null;

  // Canvas pixels per CSS pixel: the canvas is drawn at its attribute size but
  // shown at whatever size the layout gives it.
  const at = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (canvas.width / r.width), y: (e.clientY - r.top) * (canvas.height / r.height),
             p: e.pressure > 0 && e.pointerType === "pen" ? e.pressure : 0.5 };
  };
  const dot = (a) => {
    ctx.beginPath();
    ctx.arc(a.x, a.y, width * (0.5 + a.p) / 2, 0, Math.PI * 2);
    ctx.fill();
  };
  // Quadratic curve through the midpoints: smooth, and it never overshoots.
  const segment = (a, b, c) => {
    ctx.lineWidth = width * (0.5 + b.p);
    ctx.beginPath();
    ctx.moveTo((a.x + b.x) / 2, (a.y + b.y) / 2);
    ctx.quadraticCurveTo(b.x, b.y, (b.x + c.x) / 2, (b.y + c.y) / 2);
    ctx.stroke();
  };

  canvas.style.touchAction = "none";                 // no scrolling while signing on a phone
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button > 0) return;
    canvas.setPointerCapture(e.pointerId);
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineCap = ctx.lineJoin = "round";
    pts = [at(e)];
    dot(pts[0]);
    empty = false;
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!pts) return;
    for (const ev of e.getCoalescedEvents?.() ?? [e]) {
      const p = at(ev), last = pts[pts.length - 1];
      if (Math.hypot(p.x - last.x, p.y - last.y) < 1) continue;
      pts.push(p);
      if (pts.length >= 3) segment(...pts.slice(-3));
    }
  });
  const end = () => { pts = null; };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);

  return {
    clear() { ctx.clearRect(0, 0, canvas.width, canvas.height); empty = true; },
    isEmpty: () => empty,
  };
}
