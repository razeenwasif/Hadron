// The number on the Shields panel, put together from a strip of ten digits in the app's own type.
const ROOM = 3; // digits it has space for

export function countPicture(digits, n) {
  const c = document.createElement("canvas"),
    w = digits.width / 10;
  c.width = w * ROOM;
  c.height = digits.height;
  const g = c.getContext("2d");
  [...String(Math.min(n, 999))].forEach((d, i) =>
    g.drawImage(digits, +d * w, 0, w, c.height, i * w * 0.89, 0, w, c.height),
  );
  return c;
}
