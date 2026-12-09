export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const decimal = (n) => n.toFixed(1);

// Smooth grid noise with four octaves of progressively finer detail.
export function fractalNoise(random) {
  const size = 64;
  const grid = Array.from({ length: size * size }, random);
  const sample = (x, y) => grid[(y % size) * size + (x % size)];
  const ease = (t) => t * t * (3 - 2 * t);
  const mix = (a, b, t) => a + (b - a) * t;
  return (x, y) => {
    let total = 0;
    for (const frequency of [1, 2, 4, 8]) {
      const sx = x * frequency;
      const sy = y * frequency;
      const column = Math.floor(sx);
      const row = Math.floor(sy);
      const u = ease(sx - column);
      const v = ease(sy - row);
      const top = mix(sample(column, row), sample(column + 1, row), u);
      const bottom = mix(sample(column, row + 1), sample(column + 1, row + 1), u);
      total += mix(top, bottom, v) / (2 * frequency);
    }
    return total;
  };
}
