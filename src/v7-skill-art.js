// Keep the skill art independent of translated names, ordering and current model.
export function skillSeed(name) {
  let hash = 2166136261;
  for (const ch of name.trim()) hash = Math.imul(hash ^ ch.codePointAt(0), 16777619);
  return hash >>> 0;
}
const { sin, cos, PI, abs, min, max, hypot, exp, atan2, sqrt, floor } = Math,
  tau = 2 * PI;
export const mix = (a, b, t) => a + (b - a) * t;
export const sat = (x) => max(0, min(1, x));
export function rand(seed) {
  return () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
}

const palettes = [
  ['7771ea', '779aff', '69d6f6', '7ef8dc', 'd6ffd2'],
  ['8e79fe', 'b599ff', 'f5b7e7', 'ffd29c', 'bbffd6', '81edea'],
  ['e16886', 'ff9275', 'ffc995', 'ffdfab', 'f8acd9'],
  ['7b89ff', 'bca3ff', 'f793cb', 'fe9fa9', 'ffd8c4'],
  ['347bea', '59b9ff', '93cbff', 'aaa2ff', 'e3c5ff'],
  ['319f9c', '6fe3bc', 'b3f59f', 'f4eb93', 'feb887'],
  ['226ccd', '52cce9', '91f7f1', '95d1ff', 'b5a4ff'],
  ['6969e3', 'aa87ff', 'cb9eff', 'efa8fc', 'ffd6d4'],
  ['cf568e', 'ed8fd3', 'eaadff', 'b0a1ff', '7ddfea'],
];
export const idlePalette = palettes[1];
const N = 2304;
function artStyle(seed) {
  return { seed, type: (seed + 5) % pixelMasks.length, palette: palettes[(seed >>> 12) % palettes.length] };
}
// Reduce the motif to a few strokes at list scale. Independent of the canvas.
const pixelMasks = [
  (x, y, d, a, phase) => abs(d - 3.45 - 1.34 * cos(3 * a + phase)) < 0.91,
  (x, y) => abs(hypot(abs(x) - 2.5, y) - 2.45) < 0.84,
  (x, y, d, a, phase) => abs(abs(y - 1.45 * sin(x * 0.76 + phase)) - 1.8) < 0.9,
  (x, y, d, a, phase) => abs(y) < 1 + 3.3 * (0.5 + 0.5 * sin(x * 0.87 + phase)) && x % 2 === 0,
  (x, y) => abs(x) + abs(y) === 5 || abs(x) + abs(y) < 3,
  (x, y) => abs(x) < 5 && y <= 4 && y >= -5 + abs(x) * 1.4 && abs(x) !== 2,
  (x, y, d) => d < 3.3 || abs(y + x * 0.4) < 0.78,
  (x, y, d, a, phase) => abs(abs(y) - 3.3 * abs(sin(x * 0.55 + phase))) < 0.84,
  (x, y, d, a, phase) => d < 1.5 || (d > 2 && d < 3.7 + 1.7 * cos(5 * a + phase)),
  (x, y, d, a, phase) => d < 5.3 && cos(1.84 * d - a + phase) > 0.19,
  (x, y) => abs(x) > 0 && abs(y) > 0 && abs(x) < 5 && abs(y) < 5,
  (x, y) => abs(x) <= 4 && [-3, 0, 3].includes(y - floor(abs(x) * -0.5) - 1),
];
export function pixel(skill) {
  const { seed, type, palette } = artStyle(skillSeed(skill.name));
  const random = rand(seed);
  const phase = random() * tau;
  const flip = random() > 0.5 ? 1 : -1;
  const on = pixelMasks[type];
  const color = rampColor(palette, 0.44);
  let cells = '';
  for (let j = 0; j < 11; j++) {
    for (let i = 0; i < 11; i++) {
      const x = (i - 5) * flip, y = j - 5;
      if (!on(x, y, hypot(x, y), atan2(y, x), phase)) continue;
      const opacity = (0.66 + random() * 0.34).toFixed(2);
      cells += `<rect x="${i}" y="${j}" width=".95" height=".95" opacity="${opacity}"/>`;
    }
  }
  return `<svg fill="currentColor" style="color:${color}" viewBox="-1 -1 13 13" aria-hidden="true">${cells}</svg>`;
}
// Every generator produces the same number of 3D samples. Each skill owns only
// a stable key. Typography, light, projection and motion are shared by all forms.
function geometry(skill) {
  const r = rand(skill.seed ^ 0x2a31b),
    pts = [],
    p = r() * tau,
    k = r(),
    h = r(),
    sign = r() > 0.5 ? 1 : -1;
  // Normalize the silhouette once. Preserve depth for parallax and light.
  const angle =
    [-0.38, 0.12, -0.12, -0.06, 0.09, 0.08, -0.36, -0.29, -0.1, 0.1, -0.04, 0.13][skill.type] *
      sign +
    (k - 0.5) * 0.38;
  const tilt =
    [0.17, 0.12, 0.11, 0.07, 0.04, 0.1, 0, 0.1, 0.3, 0.33, 0.01, 0.08][skill.type] * sign;
  let left = Infinity,
    right = -Infinity,
    top = Infinity,
    bottom = -Infinity,
    depth = 0;
  function add(u, v, w, light, hue) {
    const x = u * cos(angle) - v * sin(angle),
      vertical = u * sin(angle) + v * cos(angle),
      y = vertical * cos(tilt) - w * sin(tilt),
      z = w * cos(tilt) + vertical * sin(tilt);
    left = min(left, x);
    right = max(right, x);
    top = min(top, y);
    bottom = max(bottom, y);
    depth = max(depth, abs(z));
    pts.push({ x, y, z, l: light, c: sat(hue), phase: r() });
  }
  function grid(cols, fn) {
    const rows = N / cols;
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < cols; i++) fn(i / cols, j / (rows - 1), i, j, rows);
  }
  function panel(a, b, c, nu, nv, shade, tint) {
    for (let j = 0; j < nv; j++)
      for (let i = 0; i < nu; i++) {
        const u = i / (nu - 1),
          v = j / (nv - 1),
          edge = i === 0 || j === 0 || i === nu - 1 || j === nv - 1;
        const xyz = a.map((x, n) => x + b[n] * u + c[n] * v);
        add(...xyz, edge ? 0.96 : shade * (0.55 + 0.5 * u), tint + 0.24 * v);
      }
  }
  switch (skill.type) {
    case 0: {
      // Knot: compute the moving normal and binormal along a trefoil.
      const spine = (t) => [
        sin(t) + 2.12 * sin(2 * t),
        cos(t) - 2.12 * cos(2 * t),
        -1.34 * sin(3 * t),
      ];
      grid(144, (u, v, i, j, n) => {
        const t = u * tau,
          a = (tau * j) / n + 0.65 * sin(3 * t + p),
          P = spine(t),
          Q = spine(t + 0.001);
        let [x, y, z] = Q.map((val, i) => val - P[i]);
        const m = hypot(x, y),
          l = hypot(x, y, z);
        const A = (0.56 + 0.11 * h + 0.13 * cos(3 * t + p)) * cos(a),
          B = (0.52 + 0.18 * k) * sin(a);
        add(
          P[0] - (A * y) / m - (B * x * z) / m / l,
          P[1] + (A * x) / m - (B * y * z) / m / l,
          P[2] + (B * m) / l,
          0.55 + 0.33 * sin(a) + 0.18 * cos(3 * a + t),
          0.5 + 0.36 * cos(2 * t + p) + 0.16 * sin(a + t)
        );
      });
      break;
    }
    case 1: {
      // Folded Möbius surface
      const turns = 1 + 2 * floor(k * 2);
      grid(128, (u, v) => {
        const t = tau * u,
          s = 2 * v - 1,
          a = (turns * t) / 2 + p,
          b = 1 + 0.43 * s * cos(a),
          w = 0.47 * sin(2 * t + p);
        add(
          1.25 * b * cos(t),
          b * sin(t) * 0.74 + 0.46 * s * sin(a) + w,
          b * sin(t) - 0.48 * s * cos(a),
          0.39 + 0.32 * abs(s) + 0.28 * cos(2 * a + s * 2),
          0.46 + 0.38 * sin(t + p) + 0.24 * s
        );
      });
      break;
    }
    case 2: {
      // Flowing, separated strands
      grid(96, (u, v, i, j) => {
        const x = (u - 0.5) * 2,
          t = tau * u * (1.05 + k * 0.6) + p,
          a = v * 3.7 + h * 1.7;
        add(
          x * 1.72,
          0.52 * sin(t + a) + 0.19 * cos(1.6 * t - a) + 0.52 * (v - 0.5) - x * 0.21,
          0.56 * cos(t + a) + 0.13 * sin(t * 2.7 + v),
          0.6 + 0.25 * sin(3 * a + t) + 0.18 * cos(j * 2),
          v * 0.82 + 0.19 * cos(t) + 0.1
        );
      });
      break;
    }
    case 3: {
      // Rippling gridded terrain
      grid(64, (u, v, i, j) => {
        const x = u * 2 - 1,
          y = v * 2 - 1,
          d = hypot(x + 0.26 * sin(p), y + 0.24 * cos(p));
        const wave =
          0.62 * cos(d * (5 + 4 * k) - 0.65) * exp(-d * d * 1.54) + 0.18 * sin(5 * x + 3 * y + p);
        add(
          x + 0.78 * y,
          y * 0.39 - x * 0.22 - wave,
          0.57 * y - x * 0.3,
          0.46 + 0.51 * wave + 0.19 * cos(j * PI) + 0.2 * abs(y),
          0.44 + 0.42 * x - 0.31 * wave + 0.1 * y
        );
      });
      break;
    }
    case 4: {
      // Bevel-cut, faceted double pyramid
      for (let face = 0; face < 8; face++)
        for (const side of [-1, 1]) {
          const a = (face * PI) / 4 + p,
            b = a + PI / 4;
          const vtx = (t) => [1.14 * cos(t), 0.34 * sin(t) + side * 0.083, sin(t)];
          const A = vtx(a),
            B = vtx(b),
            top = [0.09 * sign, side * (side === 1 ? 1.08 : 0.87), 0];
          for (let j = 0; j < 12; j++)
            for (let i = 0; i < 12; i++) {
              const u = i / 11,
                v = 1 - sqrt(1 - j / 12),
                q = A.map((val, n) => mix(mix(val, B[n], u), top[n], v));
              add(
                ...q,
                i === 0 || j === 0 || i === 11
                  ? 1
                  : 0.28 + 0.43 * abs(sin(2 * a + side)) + 0.14 * v,
                0.46 + 0.34 * cos(a) + side * (0.11 + v * 0.19)
              );
            }
        }
      break;
    }
    case 5: {
      // Cluster of tapered hexagonal prisms
      for (let m = 0; m < 8; m++) {
        const x = (m - 3.5) / 3.5,
          z = sin(5 * m + p),
          H = (0.7 + 0.94 * r()) * (1.32 - 0.63 * abs(x)),
          s = 0.135 + 0.11 * r();
        for (let j = 0; j < 24; j++)
          for (let i = 0; i < 12; i++) {
            const v = j / 23,
              a = (i * tau) / 12 + p,
              rad = s * min(1, (1 - v) * 4.6, 0.64 + v * 3) * (i % 2 ? 0.86 : 1);
            add(
              0.35 * x + x * v * 0.87 + rad * cos(a),
              0.7 - v * H + 0.08 * z,
              z * 0.34 + rad * sin(a),
              (i % 2 ? 0.38 : 0.65) + 0.25 * v + 0.16 * cos(a),
              0.5 + x * 0.31 - 0.25 * v + 0.15 * cos(a) + 0.14
            );
          }
      }
      break;
    }
    case 6: {
      // Oblique orbital disks around a shaded core
      for (let i = 0; i < N / 2; i++) {
        const z = 1 - 2 * i / (N / 2);
        const d = sqrt(1 - z * z);
        const x = d * cos(i * 2.39996), y = d * sin(i * 2.39996);
        add(0.59 * x, 0.59 * y, 0.59 * z, 0.42 + 0.4 * z + 0.28 * abs(x - y), 0.5 + 0.42 * y + 0.12 * x);
      }
      for (let j = 0; j < 9; j++)
        for (let i = 0; i < 128; i++) {
          const a = (i * PI) / 64 + p,
            d = 0.77 + j * 0.088;
          add(
            cos(a) * d,
            0.26 * sin(a) * d + (j > 6 ? 0.14 : 0) * cos(a),
            sin(a) * d,
            0.66 + 0.27 * sin(2 * a + j) + 0.12 * cos(j * PI),
            j / 10 + 0.15 * sin(a)
          );
        }
      break;
    }
    case 7: {
      // Double helix of illuminated filaments
      grid(96, (u, v, i, j) => {
        const a = u * PI * (3.25 + k * 2.25) + p + (j >= 12 ? PI : 0),
          b = ((j % 12) / 11) * tau * 0.9,
          R = 0.59 + 0.2 * cos(b);
        add(
          3 * (u - 0.5) + 0.075 * sin(b),
          R * sin(a) + 0.11 * cos(b),
          R * cos(a) + 0.12 * sin(b),
          0.55 + 0.34 * cos(b) + 0.1 * sin(a * 2),
          u * 0.86 + 0.12 * sin(a) + 0.06
        );
      });
      break;
    }
    case 8: {
      // Layered curved leaves
      const leaves = k > 0.5 ? 12 : 8,
        steps = N / leaves / 8;
      for (let m = 0; m < leaves; m++)
        for (let j = 0; j < 8; j++)
          for (let i = 0; i < steps; i++) {
            const u = i / (steps - 1),
              v = (j - 3.5) / 3.5,
              a = (m * tau) / leaves + p + u * 0.64 * sign,
              t = m % 2 ? 0.74 : 1;
            const d = 0.09 + u * t,
              w = (0.25 + h * 0.08) * sin(u * PI) ** 0.72 * v;
            add(
              d * cos(a) - w * sin(a),
              d * sin(a) + w * cos(a),
              t * 0.28 * sin(u * tau) + 0.16 * cos(v * PI) + 0.11 * (m % 2),
              0.35 + 0.41 * u + 0.28 * abs(v),
              0.21 + 0.58 * u + 0.18 * sin(a)
            );
          }
      break;
    }
    case 9: {
      // Ridged, spiralling shell
      grid(128, (u, v, i, j, n) => {
        const a = u * PI * (3.7 + h),
          b = (j * tau) / n,
          s = exp((u - 1) * 2.65),
          d = s * (0.95 + 0.42 * cos(b)) * (1 + 0.035 * cos(a * 17));
        add(
          d * cos(a),
          d * sin(a),
          s * 0.62 * sin(b),
          0.47 + 0.25 * sin(b) + 0.19 * cos(a * 14) + 0.22 * u,
          u * 0.83 + 0.15 * sin(b)
        );
      });
      break;
    }
    case 10: {
      // Exploded axonometric blocks
      for (const x of [-1, 1])
        for (const y of [-1, 1])
          for (const z of [-1, 1]) {
            const gap = 0.55 + k * 0.22,
              unit = 0.88;
            const project = ([a, b, c]) => [a - 0.88 * c, b + 0.39 * a + 0.42 * c, c + a - b];
            const origin = [x * gap - 0.44, y * gap - 0.44, z * gap - 0.44],
              axes = [
                [unit, 0, 0],
                [0, unit, 0],
                [0, 0, unit],
              ];
            for (let f = 0; f < 3; f++) {
              const a = origin.map((v, i) => v + (i === f && f !== 1 ? unit : 0));
              panel(
                project(a),
                project(axes[(f + 1) % 3]),
                project(axes[(f + 2) % 3]),
                12,
                8,
                [0.53, 0.89, 0.34][f],
                0.34 + 0.14 * y + 0.09 * x + 0.18 * sin(f * 3 + p)
              );
            }
          }
      break;
    }
    case 11: {
      // Rotating stack of cut sheets
      for (let j = 0; j < 12; j++) {
        const v = j / 11,
          a = v * (1.5 + 2 * k) + p,
          x = cos(a),
          y = sin(a),
          w = 0.78 + 0.28 * sin(v * PI);
        const project = (u, z) => [
          w * (u * x - z * y),
          0.28 * (u * y + z * x),
          w * (u * y + z * x),
        ];
        const point = project(-1, -0.64);
        point[1] += 1.52 * (v - 0.5);
        point[0] += 0.28 * cos(v * PI);
        panel(point, project(2, 0), project(0, 1.28), 16, 12, 0.65 + 0.25 * sin(v * PI), 0.76 * v);
      }
      break;
    }
  }
  const hScale = min(114 / (bottom - top), 200 / (right - left)),
    wScale = min(hScale * 1.23, 207 / (right - left));
  for (const a of pts) {
    a.x = (a.x - (left + right) / 2) * wScale;
    a.y = (a.y - (top + bottom) / 2) * hScale;
    a.z = a.z / depth;
    a.l = sat(a.l + 0.18 * a.z);
    a.order = atan2(a.y, a.x) + 0.05 * a.phase;
  }
  return pts.sort((a, b) => a.order - b.order);
}

export function rampColor(pal, t) {
  const x = sat(t) * (pal.length - 1),
    a = floor(x),
    b = min(pal.length - 1, a + 1);
  const rgb = [0, 2, 4].map((i) =>
    Math.round(
      mix(parseInt(pal[a].slice(i, i + 2), 16), parseInt(pal[b].slice(i, i + 2), 16), x - a)
    )
  );
  return 'rgb(' + rgb.join(',') + ')';
}

export function skillForm(seed) {
  const style = artStyle(seed);
  return { form: geometry(style), palette: style.palette };
}
