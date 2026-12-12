// Canvas 2D artwork from the V7 design. Coordinates and time are in logical px and seconds.
// Keep the skill art independent of translated names, ordering and current model.
export function skillSeed(name) {
  let hash = 2166136261;
  for (const ch of name.trim()) hash = Math.imul(hash ^ ch.codePointAt(0), 16777619);
  return hash >>> 0;
}
const { sin, cos, PI, abs, min, max, hypot, exp, atan2, sqrt, floor } = Math,
  tau = 2 * PI;
const mix = (a, b, t) => a + (b - a) * t;
const sat = (x) => max(0, min(1, x));
const ease = (x) => x * x * (3 - 2 * x);
function surface(w, h, scale = 1) {
  const el = document.createElement('canvas');
  el.width = w * scale;
  el.height = h * scale;
  el.setAttribute('aria-hidden', 'true');
  const c = el.getContext('2d');
  c.scale(scale, scale);
  return c;
}
function rand(seed) {
  return () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296;
}
const ramp = ' .:-=+*x%#@/\\|';
function glyphs(colors, size = 5) {
  const a = surface(16 * 8, colors.length * 8, 2);
  a.font = '600 ' + size + 'px Menlo,Consolas,monospace';
  a.textAlign = 'center';
  a.textBaseline = 'middle';
  colors.forEach((color, y) => {
    a.fillStyle = color;
    [...ramp].forEach((ch, x) => a.fillText(ch, x * 8 + 4, y * 8 + 4.3));
  });
  return (c, x, y, g, tone, k = 1) =>
    c.drawImage(a.canvas, g * 16, tone * 16, 16, 16, x - 4 * k, y - 4 * k, 8 * k, 8 * k);
}
const count = 1350;
function butterflyMask() {
  const c = surface(216, 132);
  c.translate(108, 66);
  function path(d, b, stroke = 0) {
    c.fillStyle = c.strokeStyle = 'rgb(' + b + ' ' + b + ' ' + b + ')';
    if (stroke) {
      c.lineWidth = stroke;
      c.stroke(new Path2D(d));
    } else c.fill(new Path2D(d));
  }
  function disc(x, y, radius, b, w = 0) {
    c.beginPath();
    c.arc(x, y, radius, 0, PI * 2);
    c.fillStyle = c.strokeStyle = 'rgb(' + b + ' ' + b + ' ' + b + ')';
    if (w) {
      c.lineWidth = w;
      c.stroke();
    } else c.fill();
  }
  for (const sign of [-1, 1]) {
    c.save();
    c.scale(sign, 1);
    path(
      'M2 5 C8 -16 48 -45 83 -55 C98 -58 84 -31 79 -17 Q74 6 50 12 Q75 25 59 39 Q55 53 41 50 L45 63 L31 51 Q10 52 2 13Z',
      206
    );
    path('M6 6 Q38 -38 83 -49 Q62 -5 6 6 M9 14 Q59 5 58 30 Q45 61 9 14', 86);
    for (let j = 0; j < 7; j++) {
      const x = 78 - 3 * j,
        y = -46 + j * 8;
      path('M4 9 Q' + (28 + j * 3) + ' ' + (y * 0.7 + 9) + ' ' + x + ' ' + y, 236, 1.6);
      disc(x + 4, y, 2.5, 255);
    }
    for (let j = 0; j < 6; j++) {
      const x = 24 + j * 6,
        y = 44 - j * j * 0.68;
      path('M5 10 L' + x + ' ' + y, 212, 2);
      disc(x, y, 2, 244);
    }
    path('M3 4 Q4 -16 20 -22', 255, 1.4);
    c.restore();
  }
  path('M0 -5Q8 0 0 38Q-8 0 0 -5', 244);
  return c;
}
// Both levels feed the same bounded glyph field, light and motion.
function sampleForm(c, seed) {
  const r = rand(seed),
    points = [];
  const map = c.getImageData(0, 0, 216, 132).data;
  for (let y = 1; y < 132; y += 3)
    for (let x = 1; x < 216; x += 2) {
      const i = 4 * (x + y * 216);
      const z =
        ((0.2126 * map[i] + 0.7152 * map[i + 1] + 0.0722 * map[i + 2]) * map[i + 3]) / 65025;
      if (z > 0.035)
        points.push({ x: x - 108, y: y - 66, z: z * (0.74 + 0.4 * r()), phase: r(), order: r() });
    }
  if (points.length < 24) return null;
  points.sort((a, b) => a.order - b.order);
  points.length = min(points.length, count);
  while (points.length < count) {
    const p = points[Math.floor(r() * points.length)];
    points.push({ x: p.x + r() * 9 - 4.5, y: p.y + r() * 9 - 4.5, z: p.z * 0.36, phase: r() });
  }
  return points.sort((a, b) => atan2(a.y, a.x) - atan2(b.y, b.x));
}
// L2 — standalone copy of the approved dark art lab motifs and glyph atlas.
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
const N = 2304;
function artStyle(seed) {
  return { seed, type: (seed + 5) % 12, palette: (seed >>> 12) % palettes.length };
}
// Reduce the motif to a few strokes at list scale. Independent of the canvas.
export function pixel(skill) {
  const s = artStyle(skillSeed(skill.name));
  const r = rand(s.seed),
    phase = r() * tau,
    flip = r() > 0.5 ? 1 : -1;
  const color = paintInk(rampColor(palettes[s.palette], 0.44));
  let cells = '';
  for (let j = 0; j < 11; j++)
    for (let i = 0; i < 11; i++) {
      const x = (i - 5) * flip,
        y = j - 5,
        d = hypot(x, y),
        a = atan2(y, x);
      let on;
      switch (s.type) {
        case 0:
          on = abs(d - 3.45 - 1.34 * cos(3 * a + phase)) < 0.91;
          break;
        case 1:
          on = abs(hypot(abs(x) - 2.5, y) - 2.45) < 0.84;
          break;
        case 2:
          on = abs(abs(y - 1.45 * sin(x * 0.76 + phase)) - 1.8) < 0.9;
          break;
        case 3:
          on = abs(y) < 1 + 3.3 * (0.5 + 0.5 * sin(x * 0.87 + phase)) && x % 2 === 0;
          break;
        case 4:
          on = abs(x) + abs(y) === 5 || abs(x) + abs(y) < 3;
          break;
        case 5:
          on = abs(x) < 5 && y <= 4 && y >= -5 + abs(x) * 1.4 && abs(x) !== 2;
          break;
        case 6:
          on = d < 3.3 || abs(y + x * 0.4) < 0.78;
          break;
        case 7:
          on = abs(abs(y) - 3.3 * abs(sin(x * 0.55 + phase))) < 0.84;
          break;
        case 8:
          on = d < 1.5 || (d > 2 && d < 3.7 + 1.7 * cos(5 * a + phase));
          break;
        case 9:
          on = d < 5.3 && cos(1.84 * d - a + phase) > 0.19;
          break;
        case 10:
          on = abs(x) > 0 && abs(y) > 0 && abs(x) < 5 && abs(y) < 5;
          break;
        case 11:
          on = abs(x) <= 4 && [-3, 0, 3].includes(y - floor(abs(x) * -0.5) - 1);
      }
      if (on)
        cells +=
          '<rect x="' +
          i +
          '" y="' +
          j +
          '" width=".95" height=".95" opacity="' +
          (0.66 + r() * 0.34).toFixed(2) +
          '"/>';
    }
  return (
    '<svg fill="currentColor" style="color:' +
    color +
    '" viewBox="-1 -1 13 13" aria-hidden="true">' +
    cells +
    '</svg>'
  );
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
  const add = (x, y, z, light, hue) => pts.push({ x, y, z, l: light, c: hue, noise: r() });
  function grid(cols, fn) {
    const rows = N / cols;
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < cols; i++) fn(i / cols, j / (rows - 1), i, j, rows);
  }
  function ball(u, v, rad, X = 0, Y = 0, Z = 0) {
    const z = 1 - 2 * v,
      d = sqrt(max(0, 1 - z * z)),
      x = d * cos(u),
      y = d * sin(u);
    add(
      X + rad * x,
      Y + rad * y,
      Z + rad * z,
      0.42 + 0.4 * z + 0.28 * abs(x - y),
      0.5 + 0.42 * y + 0.12 * x
    );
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
      for (let i = 0; i < N / 2; i++) ball(i * 2.39996, i / (N / 2), 0.59);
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
  for (const a of pts) {
    const x = a.x * cos(angle) - a.y * sin(angle),
      y = a.x * sin(angle) + a.y * cos(angle);
    a.x = x;
    a.y = y * cos(tilt) - a.z * sin(tilt);
    a.z = a.z * cos(tilt) + y * sin(tilt);
    left = min(left, x);
    right = max(right, x);
    top = min(top, a.y);
    bottom = max(bottom, a.y);
    depth = max(depth, abs(a.z));
  }
  const hScale = min(114 / (bottom - top), 200 / (right - left)),
    wScale = min(hScale * 1.23, 207 / (right - left));
  for (const a of pts) {
    a.x = (a.x - (left + right) / 2) * wScale;
    a.y = (a.y - (top + bottom) / 2) * hScale;
    a.z = a.z / depth;
    a.l = sat(a.l + 0.18 * a.z);
    a.c = sat(a.c);
    a.order = atan2(a.y, a.x) + 0.05 * a.noise;
  }
  return pts.sort((a, b) => a.order - b.order);
}

// Glyphs are rasterized once per theme. No network, WebGL or external fonts.
const chars = '.:;-=+*x%#@/\\|o';
function rampColor(pal, t) {
  const x = sat(t) * (pal.length - 1),
    a = floor(x),
    b = min(pal.length - 1, a + 1);
  return [0, 2, 4].map((i) =>
    Math.round(
      mix(parseInt(pal[a].slice(i, i + 2), 16), parseInt(pal[b].slice(i, i + 2), 16), x - a)
    )
  );
}
const paintInk = (rgb) => 'rgb(' + rgb.join(',') + ')';
// Decode artwork only on demand. An obsolete request cannot replace the current hover.
async function artworkForm(skill) {
  try {
    const image = new Image();
    image.src = skill.artwork;
    await image.decode();
    const w = image.naturalWidth,
      h = image.naturalHeight;
    if (!w || !h) return null;
    const scale = min(216 / w, 132 / h);
    const c = surface(216, 132);
    c.drawImage(image, (216 - w * scale) / 2, (132 - h * scale) / 2, w * scale, h * scale);
    return sampleForm(c, skill.seed);
  } catch {
    return null;
  }
}
const miniStates = {
  idle: ['空闲', '#d4ff3f', palettes[1]],
  running: ['正在处理', '#d4ff3f', ['a987ff', '74c3fc', 'a0f8db', 'd4ff5a', 'ffffdc']],
  waiting_permission: ['等待授权', '#ffcb7a', ['d37863', 'ffa655', 'ffdb77', 'fff1b8']],
  waiting_input: ['等待回答', '#ffcf87', ['d78aea', 'ffa58e', 'ffcd7d', 'ffefc0']],
  done: ['任务完成', '#72edb5', ['38bece', '63e8bc', 'b2f88b', 'ecffaf']],
  failed: ['处理失败', '#ff8783', ['d44d86', 'ff6d7a', 'ff9081', 'ffd1ad']],
  interrupted: ['连接中断', '#c3b3ff', ['7370cb', '9e94ff', 'bec3ff', 'b1e2ff']],
};

export function miniStatus(status) {
  const mode = Object.hasOwn(miniStates, status) ? status : 'idle';
  const [name, color] = miniStates[mode];
  const label = status === 'cancelled' ? '已停止' : mode === 'idle' ? 'Vizzie' : name;
  return { mode, label, color };
}

// One clock owns both canvases. The panel keeps them mounted across view changes.
export function createMotion(panel, sky, miniCanvas) {
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let destroyed = false,
    visible = true,
    home = false,
    minimized = false,
    welcome = false;
  let status = 'idle',
    skill = null,
    beat = 0,
    lastFrame = 0;
  const flight = sky.getContext('2d'),
    mini = miniCanvas.getContext('2d');
  sky.width = 800;
  sky.height = 288;
  sky.setAttribute('aria-hidden', 'true');
  flight.scale(2, 2);
  miniCanvas.width = 228;
  miniCanvas.height = 114;
  miniCanvas.setAttribute('aria-hidden', 'true');
  const mark = glyphs([
    '#9584fb',
    '#aa98fc',
    '#bfa9fc',
    '#efbffb',
    '#ffbba5',
    '#ffe4be',
    '#daffa9',
    '#a4ffd1',
    '#86dfe2',
    '#91beff',
    '#dbedff',
    '#fffef3',
  ]);
  const dust = rand(393);
  const sparkles = Array.from({ length: 83 }, () => [
    dust() * 386 + 7,
    dust() * 112 + 16,
    dust() * 6.28,
    dust(),
  ]);
  const grain = Array.from({ length: 400 }, () => [dust() * 140, dust() - 0.5, dust()]);
  let heroTime = 0,
    targetAt = -10,
    pointerX = 0,
    pointerY = 0;
  const book = new Map(),
    tones = 21;
  function atlas(index, palette = palettes[index]) {
    if (book.has(index)) return book.get(index);
    const sprites = document.createElement('canvas');
    sprites.width = chars.length * 24;
    sprites.height = (tones + 1) * 24;
    const c = sprites.getContext('2d');
    c.textBaseline = 'middle';
    c.textAlign = 'center';
    c.font = '600 17px Menlo,Consolas,monospace';
    for (let j = 0; j <= tones; j++) {
      c.fillStyle = j === tones ? '#ffffed' : paintInk(rampColor(palette, j / (tones - 1)));
      for (let i = 0; i < chars.length; i++) c.fillText(chars[i], i * 24 + 12, j * 24 + 12.4);
    }
    const pen = (c, x, y, g, tone, dim) =>
      c.drawImage(sprites, g * 24, tone * 24, 24, 24, x - dim / 2, y - dim / 2, dim, dim);
    book.set(index, pen);
    return pen;
  }

  const idleForm = sampleForm(butterflyMask(), 894);
  let activeShape = idleForm,
    activeSkill = null,
    activePalette = null;
  // Keep the last projected positions, even when a new hover interrupts a morph.
  // Both samplers sort by angle, so different sample counts can share the transition.
  const motes = Array.from({ length: N }, () => ({}));
  let source = null,
    drawn = 0;
  function setShape(shape, palette = null) {
    if (shape === activeShape) return;
    if (activeShape === idleForm) {
      gaze.last = null;
      for (const p of wingDots) p.kick = p.heat = 0;
    }
    source = drawn && !reduceMotion.matches ? motes.slice(0, drawn).map((p) => ({ ...p })) : null;
    activeShape = shape;
    activePalette = palette;
    targetAt = heroTime;

    if (reduceMotion.matches && canDrawHome()) paintFlight(0);
  }

  // Bound cached geometry and share decoding across interrupted hovers. Refresh
  // on a change to packaged PNG bytes, even if the skill identifier is unchanged.
  const forms = new Map();
  async function showSkillForm(next) {
    if (!next) {
      activeSkill = null;
      setShape(idleForm);
      return;
    }
    const name = next.name.trim(),
      artwork = next.artwork?.startsWith('data:image/png;base64,') ? next.artwork : '';
    if (activeSkill?.name === name && activeSkill.artwork === artwork) return;
    let entry = forms.get(name);
    if (!entry || entry.artwork !== artwork) entry = { name, artwork, seed: skillSeed(name) };
    forms.delete(name);
    forms.set(name, entry);
    if (forms.size > 8) forms.delete(forms.keys().next().value);
    activeSkill = entry;
    if (!entry.form && artwork) {
      entry.loading ??= artworkForm(entry);
      const form = await entry.loading;
      if (destroyed || activeSkill !== entry) return;
      entry.form = form;
    }
    if (!entry.form) {
      const style = artStyle(entry.seed);
      entry.form = geometry(style);
      entry.palette = style.palette;
    }
    setShape(entry.form, entry.palette);
  }
  // Flight rig: the original V7 samples stay in rest coordinates. Each point
  // rides a curved strip hinged to the thorax. q.z is ink, not spatial depth.
  const butterflyScale = 0.9;
  const wingCols = 24,
    wingRows = 26,
    stride = wingCols + 1;
  const membrane = Array.from({ length: 2 * stride * (wingRows + 1) }, () => ({
    x: 0,
    y: 0,
    z: 0,
  }));
  const wingDots = idleForm.map((q) => {
    const u = max(0, abs(q.x) - 2) / 4,
      v = (q.y + 70) / 5.5;
    const side = q.x < 0 ? -1 : 1,
      col = min(wingCols - 1, floor(u)),
      row = min(wingRows - 1, max(0, floor(v)));
    const cell = (side < 0 ? 0 : stride * (wingRows + 1)) + row * stride + col;
    return {
      cell,
      side,
      s: sat(u - col),
      r: sat(v - row),
      x: 200,
      y: 72,
      z: 0,
      heat: 0,
      kick: 0,
      dx: 0,
      dy: 0,
      vein: cos(atan2(q.y - 6, abs(q.x)) * 36),
      body: abs(q.x) <= 4 && q.y > -6 && q.y < 39,
    };
  });
  const paintOrder = wingDots.map((_, i) => i);
  const wingPen = atlas('iridescence', [
    '6961c4',
    '907df7',
    'b99eff',
    'efaaf0',
    'ffc296',
    'ffedba',
    'caffa0',
    '8ef5d7',
    '77cdea',
    '8b9dff',
    'a18cf5',
  ]);
  const gaze = { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0, beamX: 0, beamY: 0, last: null };
  function releaseGaze(reset = false) {
    gaze.tx = gaze.ty = 0;
    gaze.last = null;
    if (!reset) return;
    gaze.x = gaze.y = gaze.vx = gaze.vy = gaze.beamX = gaze.beamY = 0;
    pointerX = pointerY = 0;
    for (const p of wingDots) p.kick = p.heat = 0;
  }

  function moveGaze(dt) {
    // Analytic damped spring. A slow frame cannot amplify the motion.
    const decay = exp(-13 * dt),
      a = cos(8 * dt),
      b = sin(8 * dt) / 8;
    const x = gaze.x - gaze.tx,
      y = gaze.y - gaze.ty;
    gaze.x = gaze.tx + decay * (x * a + (gaze.vx + 13 * x) * b);
    gaze.y = gaze.ty + decay * (y * a + (gaze.vy + 13 * y) * b);
    gaze.vx = decay * (gaze.vx * a - (13 * gaze.vx + 233 * x) * b);
    gaze.vy = decay * (gaze.vy * a - (13 * gaze.vy + 233 * y) * b);
    // Light leads the turn. The silk follows, then the glints fade.
    gaze.beamX = mix(gaze.beamX, gaze.tx, 1 - exp(-18 * dt));
    gaze.beamY = mix(gaze.beamY, gaze.ty, 1 - exp(-18 * dt));
  }

  function traceWing(x, y, time) {
    const last = gaze.last;
    gaze.last = { x, y, time };
    if (!last || time - last.time > 100 || source) return;
    const dx = x - last.x,
      dy = y - last.y,
      len2 = dx * dx + dy * dy;
    if (len2 < 0.5) return;
    const len = sqrt(len2),
      power = sat((len / max(6, time - last.time)) * 1.4);
    // Distance to the swept segment keeps fast pointer movements continuous.
    for (const p of wingDots) {
      const sx = p.x - last.x,
        sy = p.y - last.y,
        k = sat((sx * dx + sy * dy) / len2);
      const d2 = (sx - k * dx) ** 2 + (sy - k * dy) ** 2;
      if (d2 > 26 * 26 || p.body) continue;
      const impulse = power * (1 - d2 / 676) ** 2;
      if (impulse > p.kick) {
        p.kick = impulse;
        p.dx = dx / len;
        p.dy = dy / len;
      }
    }
  }

  function bendWings(t) {
    const yaw = 0.36 * gaze.x + 0.024 * sin(0.83 * t),
      pitch = 0.215 * gaze.y + 0.025 * cos(0.92 * t);
    const cy = cos(yaw),
      sy = sin(yaw),
      cp = cos(pitch),
      sp = sin(pitch);
    const bank = 0.073 * gaze.x + 0.012 * sin(0.91 * t),
      cb = cos(bank),
      sb = sin(bank);
    // A single, steady phase keeps the wings from snapping at each reversal.
    const beat = 1.78 * t;
    let n = 0;
    for (const side of [-1, 1])
      for (let j = 0; j <= wingRows; j++) {
        const y0 = j * 5.5 - 70,
          tail = ease(sat((y0 - 5) / 52));
        // Tuck the forewing tips inward in the rest shape, before the 3D turn.
        const taper = 0.86 + 0.0019 * y0;
        let span = 2,
          depth = 0;
        for (let i = 0; i <= wingCols; i++) {
          const u = i / wingCols,
            phase = beat - 0.72 * u - 0.45 * tail + 0.0025 * y0;
          // Integrate along the span instead of scaling the silhouette.
          // The inner membrane arches and the tips curl back a little later.
          const angle =
            0.085 +
            0.18 * cos(phase) +
            0.14 * cos(u * PI) -
            0.09 * tail +
            0.042 * sin(y0 * 0.047 + phase) +
            side * (0.055 * gaze.x + 0.105 * Math.tanh(gaze.vx * 0.2));
          if (i) {
            span += 4 * cos(angle);
            depth += 4 * sin(angle);
          }
          const x = side * (2 + (span - 2) * taper);
          const y =
            y0 -
            2.4 +
            u * (1.65 * sin(phase - 0.6) - 1.1 * cos(phase)) +
            tail * u * 3 * sin(phase - 1.3);
          const z = depth + u * (2 * sin(y0 * 0.087 + phase) + 2 * cos(u * 11 - 0.065 * y0));
          const xx = cy * x + sy * z,
            zz = cy * z - sy * x,
            yy = cp * y + sp * zz;
          const node = membrane[n++];
          node.x = xx * cb - yy * sb;
          node.y = xx * sb + yy * cb;
          node.z = cp * zz - sp * y;
        }
      }
  }

  function projectButterfly(t, dt, cx, cy, lampX, lampY, slope) {
    bendWings(t);
    const cool = exp(-dt / 0.18),
      settle = exp(-dt / 0.21);
    let top = 0,
      bottom = 0;
    for (let i = 0; i < count; i++) {
      const q = idleForm[i],
        p = wingDots[i],
        { cell, side, s, r } = p;
      const a = membrane[cell],
        b = membrane[cell + 1],
        c = membrane[cell + stride],
        d = membrane[cell + stride + 1];
      const ux = mix(b.x - a.x, d.x - c.x, r),
        uy = mix(b.y - a.y, d.y - c.y, r),
        uz = mix(b.z - a.z, d.z - c.z, r);
      const vx = mix(c.x - a.x, d.x - b.x, s),
        vy = mix(c.y - a.y, d.y - b.y, s),
        vz = mix(c.z - a.z, d.z - b.z, s);
      const nx = side * (uy * vz - uz * vy),
        ny = side * (uz * vx - ux * vz),
        nz = side * (ux * vy - uy * vx);
      const norm = 1 / max(1e-5, sqrt(nx * nx + ny * ny + nz * nz));
      const ripple = p.kick * (0.6 + 0.4 * q.phase);
      const x = mix(a.x, c.x, r) + s * ux + side * (min(2, abs(q.x)) - 2) + p.dx * ripple * 5;
      const baseY = mix(a.y, c.y, r) + s * uy;
      const y = baseY + p.dy * ripple * 4;
      const baseZ = mix(a.z, c.z, r) + s * uz + 3.4 * (q.z - 0.6) + (p.body ? 5 : 0);
      const z = baseZ + ripple * 23;
      const scale = 300 / (300 - z);
      p.x = x * scale;
      p.y = y * scale;
      p.z = z;
      // Fit the undisturbed surface. A brush over one tip must not shift the opposite wing.
      const restY = (baseY * 300) / (300 - baseZ);
      top = min(top, restY);
      bottom = max(bottom, restY);
      // Lighting uses the camera-space normal, a moving point light and the
      // view vector. The vein pattern breaks up the broad specular band.
      const lx = lampX - x,
        ly = lampY - y,
        lz = 104 - z;
      const incident = sat(
        ((lx * nx + ly * ny + lz * nz) * norm) / sqrt(lx * lx + ly * ly + lz * lz)
      );
      const facing = sat(
        ((nz * (300 - z) - nx * x - ny * y) * norm) / sqrt(x * x + y * y + (300 - z) ** 2)
      );
      const rim = 1 - facing;
      const aim = p.y - lampY - (p.x - lampX) * slope;
      const beam = exp(-(aim * aim) / (130 + 0.008 * lx * lx));
      const glint = beam * (0.33 + 0.67 * incident) + 0.6 * ripple;
      p.heat = max(glint, p.heat * cool);
      const sheen =
        0.5 +
        0.5 *
          sin(0.065 * abs(q.x) - q.y * 0.045 + 3.9 * rim + 0.91 * sin(0.85 * t) + 0.28 * p.vein);
      const ink = sat(
        0.68 * q.z +
          0.14 * incident +
          0.13 * sheen +
          0.25 * p.heat +
          0.105 * p.vein +
          (0.09 * z) / 70
      );
      const hue =
        0.46 +
        0.33 * sin(0.061 * abs(q.x) + q.y * 0.049 + 2.1 * rim + 0.62 * sin(0.72 * t)) +
        0.19 * (incident - 0.53) +
        0.075 * p.vein;
      p.hue = p.body || p.heat > 0.9 || ink > 0.97 ? tones : Math.round(sat(hue) * (tones - 1));
      const edge = abs(q.x) > 48 && p.vein > 0.32;
      p.opacity = sat(0.16 + 0.81 * ink + 0.22 * rim + 0.1 * edge + z * 0.002);
      p.size = (5.55 + 1.92 * ink + 0.92 * q.phase) * scale * butterflyScale;
      const line = atan2(
        uy * abs(q.x) + vy * (q.y - 6) * 0.73,
        ux * abs(q.x) + vx * (q.y - 6) * 0.73
      );
      p.angle = line;
      const stroke =
        abs(sin(line)) > 0.86 ? 13 : abs(sin(line)) < 0.23 ? 3 : sin(2 * line) > 0 ? 12 : 11;
      p.glyph = q.phase < 0.26 ? stroke : max(1, Math.round(sat(ink + z * 0.002) * 10));
      p.kick *= settle;
    }
    // Anchor the body at rest. Reframe only as the viewer turns the wings.
    const turn = ease(sat(gaze.x * gaze.x + gaze.y * gaze.y));
    const fit = mix(1, min(1, 127 / (bottom - top)), turn),
      mid = (top + bottom) * 0.5 * turn;
    for (const p of wingDots) {
      p.x = cx + p.x * fit * butterflyScale;
      const y = (p.y - mid) * fit;
      p.y =
        cy +
        butterflyScale * (abs(y) < 60 ? y : Math.sign(y) * (60 + 4 * Math.tanh((abs(y) - 60) / 4)));
    }
    paintOrder.sort((a, b) => wingDots[a].z - wingDots[b].z);
  }

  function paintFlight(t, dt = 0) {
    const c = flight;
    const butterfly = activeShape === idleForm,
      procedural = activePalette !== null;
    if (dt) moveGaze(dt);
    const gx = gaze.x,
      gy = gaze.y;
    const cx = 200 + gx * 7,
      cy = 72 + (butterfly ? 1.1 : 1.8) * sin(t * 1.6) + gy * 1.5;
    const posX = 329 + 8 * cos(t * 0.8) + gaze.beamX * 22,
      posY = 88 + 10 * sin(t * 0.8) + gaze.beamY * 24;
    const focusX = cx + gaze.beamX * 58,
      focusY = cy + gaze.beamY * 36 + 13 * sin(0.94 * t);
    const slope = (posY - focusY) / (posX - focusX);
    if (butterfly) projectButterfly(t, dt, cx, cy, posX - cx, posY - cy, slope);
    c.clearRect(0, 0, 400, 144);
    c.save();
    const hazeX = 200 - gx * 6,
      hazeY = 73 - gy * 5;
    c.save();
    c.translate(hazeX, hazeY);
    c.scale(1, 0.52);
    const glow = c.createRadialGradient(0, 0, 0, 0, 0, 137);
    glow.addColorStop(0, '#9e71fc35');
    glow.addColorStop(1, '#9988fe00');
    c.fillStyle = glow;
    c.fillRect(-138, -138, 276, 276);
    c.restore();
    // A grazing shaft points at the same spot as the light on the wings.
    c.save();
    c.translate(posX, posY);
    c.rotate(Math.atan(slope));
    const beam = c.createLinearGradient(0, 0, -206, 0);
    ['#cefaa6aa', '#99f7df55', '#9c93fa26', '#c488fd00'].forEach((v, i) =>
      beam.addColorStop(i / 3, v)
    );
    c.fillStyle = beam;
    for (let i = 0; i < 27; i++) {
      c.globalAlpha = 0.052;
      c.beginPath();
      c.moveTo(0, 0);
      c.lineTo(-208, -i * 3);
      c.lineTo(-208, i * 2.8);
      c.fill();
    }
    c.fillStyle = '#e8ffed';
    for (const [x, y, v] of grain) {
      c.globalAlpha = (1 - x / 145) * v * 0.38;
      c.fillRect(-x, y * x * 0.63, 0.7, 0.7);
    }
    c.restore();
    for (const [x, y, w, q] of sparkles) {
      c.globalAlpha = (0.12 + 0.63 * sqSin(w + t * 0.83)) * sat((abs(x - 200) - 42) / 57);
      const layer = q > 0.905 ? 16 : q > 0.52 ? -6 : -2;
      mark(
        c,
        x + 4 * sin(t * 0.5 + w) + layer * gx,
        y + 5 * cos(t * 0.62 + w) + layer * gy * 0.65,
        q > 0.905 ? 5 : 1,
        Math.floor(w * 1.7),
        q > 0.905 ? 1.8 : 1.3
      );
    }
    const progress = reduceMotion.matches ? 1 : sat((t - targetAt) / 0.72);
    if (progress === 1) source = null;
    const pen = butterfly ? wingPen : procedural ? atlas(activePalette) : mark;
    const beamY = sin(t * 0.8),
      shade = sin(t) * 0.08;
    const turn = 0.17 * sin(0.79 * t) + pointerX * 0.46,
      tilt = 0.065 * sin(t * 0.66) + pointerY * 0.34;
    const ct = cos(turn),
      st = sin(turn),
      ca = cos(tilt),
      sa = sin(tilt);
    drawn = max(activeShape.length, source?.length || 0);
    for (let i = 0; i < drawn; i++) {
      const p = motes[i],
        idx = floor((i * activeShape.length) / drawn),
        q = activeShape[idx];
      let x, y, hue, glyph, size, opacity;
      if (butterfly) {
        const dot = wingDots[idx];
        x = dot.x;
        y = dot.y;
        hue = dot.hue;
        glyph = dot.glyph;
        size = dot.size;
        opacity = dot.opacity;
      } else if (procedural) {
        const n = q.noise,
          depth = q.z * 34,
          z = depth * ct - q.x * st,
          scale = 1 + z * 0.0015;
        const swing = sin(q.x * 0.046 + q.y * 0.041 - t * 1.5),
          pulse = cos(q.y * 0.073 - 0.9 * t);
        x = (q.x * ct + depth * st) * scale + 1.7 * swing;
        y = (q.y * ca + z * sa) * scale + 1.2 * pulse;
        const lit = exp(-((y - (x * (posY - cy)) / (posX - cx) - 13 * sin(0.85 * t)) ** 2) / 126);
        const value = sat(q.l * (0.88 + 0.11 * swing) + lit * 0.2 + z * 0.002);
        hue =
          value > 0.955 || (lit > 0.75 && n > 0.53)
            ? tones
            : Math.round(sat(q.c + shade + 0.09 * swing + (0.07 * z) / 40) * (tones - 1));
        glyph =
          n < 0.24
            ? swing > 0.45
              ? 11
              : pulse > 0.45
                ? 12
                : 13
            : n > 0.95
              ? 14
              : floor(value * 10.6);
        size = (6.05 + 2.2 * value) * (0.88 + 0.24 * n);
        opacity = sat(0.09 + value * 1.04);
      } else {
        x = q.x;
        y = q.y;
        const u = abs(x) / 90,
          theta = atan2(y, x),
          f = sin(t * 1.9 + u * 4 + y * 0.042);
        const wave = sin(x * 0.046 + y * 0.044 - 1.44 * t);
        x += 2.3 * wave;
        y += 1.3 * f;
        const lit = exp(-((y - 21 - x * 0.24 - beamY * 31) ** 2) / 270);
        const value = sat(q.z * (0.83 + 0.21 * wave) + lit * 0.19);
        hue = max(
          0,
          floor(4.8 + 3.45 * sin(abs(theta - PI * 0.5) * 1.6 + u * 2 - t * 0.64) + 1.75 * wave)
        );
        if (value > 0.96 || lit > 0.88) hue = 10 + (q.phase > 0.54 ? 1 : 0);
        const angle = theta + f * 0.5,
          edge = sin(angle) * cos(angle);
        const stroke = abs(edge) < 0.18 ? (abs(sin(angle)) > 0.7 ? 13 : 3) : edge > 0 ? 12 : 11;
        glyph = q.phase < 0.29 && value > 0.27 ? stroke : max(1, Math.round(value * 10));
        size = 0.94;
        opacity = sat(0.08 + value * 1.1);
      }
      if (!butterfly) {
        x = cx + x;
        y = cy + y * 0.95;
      }
      p.pen = pen;
      p.size = size;
      p.glyph = glyph;
      p.hue = hue;
      if (source) {
        const j = floor((i * source.length) / drawn),
          o = source[j];
        const a = ease(sat(progress * 1.26 - (q.noise ?? q.phase) * 0.26)),
          drift = a * (1 - a);
        x = mix(o.x, x, a) + drift * 73 * sin(i * 5.47 + t * 3);
        y = mix(o.y, y, a) + drift * 67 * cos(i * 1.09 + t * 4);
        // A repeated sample fades in/out instead of doubling its brightness.
        const start = j === floor(((i - 1) * source.length) / drawn) ? 0 : o.opacity;
        const end = idx === floor(((i - 1) * activeShape.length) / drawn) ? 0 : opacity;
        opacity = mix(start, end, a) * (1 - drift * 1.65);
        if (a < 0.5) {
          p.pen = o.pen;
          p.size = o.size;
          p.glyph = o.glyph;
          p.hue = o.hue;
        }
      }
      p.x = x;
      p.y = y;
      p.opacity = opacity;
    }
    for (let i = 0; i < drawn; i++) {
      const j = butterfly && !source ? paintOrder[i] : i,
        p = motes[j];
      c.globalAlpha = p.opacity;
      if (butterfly && !source && p.glyph >= 11) {
        c.save();
        c.translate(p.x, p.y);
        c.rotate(0.35 * sin(2 * wingDots[j].angle));
        p.pen(c, 0, 0, p.glyph, p.hue, p.size);
        c.restore();
      } else p.pen(c, p.x, p.y, p.glyph, p.hue, p.size);
    }
    c.globalAlpha = 1;
    c.translate(posX, posY);
    c.rotate(-0.11 + Math.atan(slope) * 0.35);
    c.fillStyle = '#fcfff5';
    c.strokeStyle = '#15151e';
    c.lineWidth = 1.25;
    const cursor = new Path2D('M0 0L16 9 9 10 6 17Z');
    c.stroke(cursor);
    c.fill(cursor);
    c.restore();
  }
  function sqSin(x) {
    return sin(x) ** 2;
  }

  function pointerMove(e) {
    if (!canDrawHome() || reduceMotion.matches || e.pointerType === 'touch') return;
    const rect = sky.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = (400 * (e.clientX - rect.left)) / rect.width,
      y = (144 * (e.clientY - rect.top)) / rect.height;
    const near = 1 - ease(sat((abs(y - 72) - 72) / 140));
    const frame = panel.getBoundingClientRect();
    pointerX = (e.clientX - frame.left) / frame.width - 0.5;
    pointerY = (e.clientY - frame.top) / frame.height - 0.5;
    gaze.tx = mix(0.5 * pointerX, Math.tanh((x - 200) / 86), near);
    gaze.ty = mix(0.5 * pointerY, Math.tanh((y - 72) / 42), near);
    if (activeShape === idleForm && y >= 0 && y <= 144) traceWing(x, y, e.timeStamp);
    else gaze.last = null;
  }
  const miniCount = 332;
  const miniRand = rand(714);
  const miniDots = Array.from({ length: miniCount }, () => ({
    n: miniRand(),
    f: miniRand() * tau,
  }));
  const miniDust = Array.from({ length: 62 }, () => [
    miniRand() * 66 - 33,
    miniRand() * 32 - 16,
    miniRand() * tau,
  ]);
  let miniMode = '',
    miniTime = 0,
    miniStart = 0,
    miniFrom = null;
  const miniForms = new Map();

  function makeMiniForm(mode) {
    const pts = [];
    if (mode === 'idle') {
      for (let i = 0; i < miniCount; i++) {
        const a = idleForm[floor(((i + 0.5) * idleForm.length) / miniCount)];
        pts.push({ x: a.x * 0.247, y: (a.y - 3) * 0.233, z: a.z });
      }
    } else if (mode === 'running') {
      // Eight parallel threads around a figure-eight curve. Compute a normal
      // per sample so the band twists at the central crossing.
      for (let i = 0; i < miniCount; i++) {
        const a = (tau * (i % 83)) / 83,
          b = (tau * floor(i / 83)) / 4;
        pts.push({ x: 22 * cos(a), y: 9 * sin(2 * a), a, b });
      }
    } else {
      const mask = surface(64, 36, 4);
      mask.translate(32, 18);
      mask.lineJoin = mask.lineCap = 'round';
      const path = (d, w = 0) => {
        const trace = new Path2D(d);
        if (w) {
          mask.lineWidth = w;
          mask.stroke(trace);
        } else mask.fill(trace);
      };
      if (mode === 'waiting_permission') {
        path('M0 -13 Q6 -9 13 -9 Q13 7 0 14 Q-13 7 -13 -9 Q-6 -9 0 -13 Z', 3.2);
        path('M-1.3 0 A3.4 3.4 0 1 1 1.3 0 L2.4 5 H-2.4Z');
      } else if (mode === 'waiting_input') {
        path(
          'M-11 -11 H11 Q18 -11 18 -4 V3 Q18 9 11 9 H-2 L-10 14 L-9 9 H-11 Q-18 9 -18 3 V-4 Q-18 -11 -11 -11Z',
          2.85
        );
        for (const x of [-8, 0, 8]) {
          mask.beginPath();
          mask.arc(x, -1, 2.15, 0, tau);
          mask.fill();
        }
      } else if (mode === 'done') {
        path('M-16 -1 L-6 10 L16 -11', 6.6);
      } else if (mode === 'failed') {
        path('M-11 -11 L11 11 M-11 11 L11 -11', 6.6);
      } else {
        // Two parted links. Leave a gap, even in a static frame.
        path(
          'M-6 -7 H-12 A7 7 0 0 0 -12 7 H-6 M6 -7 H12 A7 7 0 0 1 12 7 H6 M-11 0 H-4 M4 0 H11',
          3.75
        );
        path('M-1 -6 L1 -12 M1 6 L-1 12', 2.2);
      }
      const rgba = mask.getImageData(0, 0, 256, 144).data;
      for (let row = 0; row < 36; row++)
        for (let col = 0; col < 64; col++) {
          const x = col + 0.25 + 0.5 * (row % 2),
            y = row + 0.5;
          if (rgba[(floor(y * 4) * 256 + floor(x * 4)) * 4 + 3] > 95)
            pts.push({ x: x - 32, y: y - 18, z: sin(x * 0.27 + y * 0.2) });
        }
    }
    pts.sort((a, b) => atan2(a.y, a.x) - atan2(b.y, b.x));
    return Array.from(
      { length: miniCount },
      (_, i) => pts[floor(((i + 0.5) * pts.length) / miniCount)]
    );
  }

  function drawMini() {
    const mode = miniMode,
      t = reduceMotion.matches ? 0 : miniTime,
      age = reduceMotion.matches ? 2 : t - miniStart;
    const form = miniForms.get(mode),
      pen = atlas(mode, miniStates[mode][2]);
    if (age >= 0.62) miniFrom = null;
    function prepare(ctx, scale) {
      ctx.setTransform(scale, 0, 0, scale, ctx.canvas.width / 2, ctx.canvas.height / 2);
      ctx.clearRect(-40, -20, 80, 40);
      ctx.save();
      ctx.scale(1, 0.73);
      const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, 23);
      glow.addColorStop(0, miniStates[mode][1] + '1d');
      glow.addColorStop(1, miniStates[mode][1] + '00');
      ctx.fillStyle = glow;
      ctx.fillRect(-24, -24, 48, 48);
      ctx.restore();
      for (const [x, y, w] of miniDust) {
        if (abs(x) < 16 && abs(y) < 11) continue;
        ctx.globalAlpha = (0.17 + 0.5 * sqSin(t * 0.74 + w)) * (abs(x) > 28 ? 0.55 : 1);
        pen(ctx, x, y + 0.6 * sin(t + w), w > 5.65 ? 5 : 0, floor(w * 3), w > 5.65 ? 2.1 : 2.6);
      }
      ctx.globalAlpha = 1;
    }
    prepare(mini, 3);
    const flap = 0.94 - 0.35 * Math.pow(0.5 + 0.5 * cos(2.3 * t + 1.8), 4);
    const cycle = age % 2.2;
    const shakeTime = max(0, cycle - 0.42);
    const shake = 1.55 * sin(shakeTime * 34) * exp(-6 * shakeTime);
    for (let i = 0; i < miniCount; i++) {
      const q = form[i],
        p = miniDots[i],
        n = p.n,
        w = p.f;
      let x = q.x,
        y = q.y,
        z = q.z || 0,
        light = 0;
      if (mode === 'idle') {
        const edge = abs(x) / 22;
        x *= flap + 0.04 * sin(y * 0.25 + t);
        y += edge * (5 * (flap - 0.94) + 0.6 * sin(2 * t + edge));
        light = 0.15 * z;
      } else if (mode === 'running') {
        const a = q.a,
          b = q.b + 2 * a - t * 2.2,
          dx = -22 * sin(a),
          dy = 18 * cos(2 * a);
        const arm = (3.2 * cos(b)) / hypot(dx, dy);
        x -= arm * dy;
        y += arm * dx + 1.5 * sin(3 * a - t * 2);
        z = 0.6 * sin(b) + 0.4 * sin(a);
        light = 0.45 * Math.pow(0.5 + 0.5 * cos(a - 2.6 * t), 10) + 0.17 * z;
      } else if (mode === 'waiting_permission') {
        const key = abs(x) < 4.5 && abs(y) < 5.5;
        const pulse = Math.pow(0.5 + 0.5 * cos(2.55 * t), 5);
        if (key) {
          x *= 1 + 0.1 * pulse;
          y -= 0.7 * pulse;
          light = 0.22 + 0.23 * pulse;
        } else light = 0.36 * exp(-((y - 12 * sin(1.3 * t)) ** 2) / 9);
      } else if (mode === 'waiting_input') {
        if (abs(x) < 11 && abs(y + 1) < 3) {
          const pulse = Math.pow(0.5 + 0.5 * cos(3.2 * t - 1.1 * Math.round(x / 8)), 4);
          y -= 2 * pulse;
          light = 0.15 + 0.36 * pulse;
        }
      } else if (mode === 'done') {
        light = 0.5 * exp(-((x + 35 - 42 * cycle) ** 2) / 28);
      } else if (mode === 'failed') {
        x += shake;
        light = 0.32 * exp(-((hypot(x, y) + 7 - 17 * cycle) ** 2) / 16);
      } else if (mode === 'interrupted') {
        const delta = 0.6 + 0.85 * sin(t * 2.1);
        if (abs(x) > 2.2) x += Math.sign(x) * delta;
        light = 0.34 * sqSin(t * 2 + Math.sign(x));
      }
      const shimmer = sin(0.17 * x + 0.22 * y - t * 1.1);
      let tone = sat(0.5 + 0.33 * sin(0.084 * x - 0.13 * y + t * 0.55) + 0.15 * shimmer + 0.06 * z);
      if (mode === 'idle')
        tone = sat(0.48 + 0.36 * sin(abs(x) * 0.23 + y * 0.08 - t * 0.49) + 0.14 * z);
      let alpha = sat(0.59 + n * 0.31 + 0.12 * shimmer + light);
      let glyph = n < 0.19 ? (shimmer > 0.05 ? 11 : 12) : [3, 5, 5, 6, 7, 8, 9, 10][floor(n * 8)];
      if (light > 0.35 || n > 0.97) tone = 1.05;
      let brush = pen;
      if (miniFrom) {
        const o = miniFrom[i],
          u = ease(sat((age / 0.62) * 1.3 - 0.3 * n)),
          arc = u * (1 - u);
        x = mix(o.x, x, u) + arc * 14 * cos(w + age * 5);
        y = mix(o.y, y, u) + arc * 11 * sin(w + age * 4);
        alpha = mix(o.alpha, alpha, u) * (1 - 1.55 * arc);
        if (u < 0.5) {
          brush = o.brush;
          tone = o.tone;
          glyph = o.glyph;
        }
      }
      p.x = x;
      p.y = y;
      p.alpha = alpha;
      p.tone = tone;
      p.glyph = glyph;
      p.brush = brush;
      const color = Math.round(tone * (tones - 1));
      const size = (mode === 'idle' || mode === 'running' ? 2.3 : 1.68) + n * 0.63;
      mini.globalAlpha = alpha;
      brush(mini, x, y, glyph, color, size * 1.32);
    }
    mini.globalAlpha = 1;
  }

  function syncMini() {
    const { mode } = miniStatus(status);
    if (miniMode !== mode) {
      miniFrom = miniMode && !reduceMotion.matches ? miniDots.map((p) => ({ ...p })) : null;
      miniMode = mode;
      miniStart = miniTime;
      if (!miniForms.has(mode)) miniForms.set(mode, makeMiniForm(mode));
    }
    drawMini();
  }

  function canDrawHome() {
    return visible && !document.hidden && !minimized && home && sky.isConnected;
  }
  function tick(ms) {
    beat = 0;
    if (ms - lastFrame >= 1000 / (minimized ? 30 : 36)) {
      const dt = min(0.05, (ms - lastFrame) / 1000);
      lastFrame = ms;
      if (minimized) {
        miniTime += dt;
        drawMini();
      } else {
        heroTime += dt;
        if (sky.isConnected) paintFlight(heroTime, dt);
      }
    }
    beat = requestAnimationFrame(tick);
  }

  function syncMotion() {
    cancelAnimationFrame(beat);
    beat = 0;
    if (!canDrawHome() || reduceMotion.matches) releaseGaze(true);
    if (destroyed || !visible || document.hidden) return;
    if (minimized) syncMini();
    else if (canDrawHome()) {
      showSkillForm(skill);
      paintFlight(reduceMotion.matches ? 0 : heroTime);
    } else return;
    if (!reduceMotion.matches) beat = requestAnimationFrame(tick);
  }

  const entrance = [];
  function clearEntrance() {
    for (const animation of entrance) animation.cancel();
    entrance.length = 0;
  }

  function animateWelcome() {
    if (!welcome || reduceMotion.matches || entrance.length > 1) return;
    // The bridge may deliver the first catalog after the hero is already mounted.
    // Animate the initial rows once, without restarting the hero on refresh.
    const selector = entrance.length ? '.vd-welcome-card' : '.vd-welcome-hero,.vd-welcome-card';
    for (const item of panel.querySelectorAll(selector)) {
      const animation = item.animate(
        [
          { opacity: 0, transform: 'translateY(7px)' },
          { opacity: 1, transform: 'none' },
        ],
        {
          duration: 390,
          delay: 35 * entrance.length,
          easing: 'cubic-bezier(.2,.8,.2,1)',
          fill: 'backwards',
        }
      );
      if (entrance[0]?.startTime != null && entrance[0].playState === 'running') {
        animation.startTime = entrance[0].startTime;
      }
      entrance.push(animation);
    }
  }

  function update(next) {
    if (destroyed) return;
    const sceneChanged = home !== next.home || minimized !== next.mini;
    const stateChanged = status !== next.status;
    home = next.home;
    minimized = next.mini;
    status = next.status;
    skill = next.skill;
    const showWelcome = next.welcome ?? home;
    if (welcome !== showWelcome) {
      welcome = showWelcome;
      clearEntrance();
    }
    if (canDrawHome()) animateWelcome();
    if (!minimized) miniMode = '';
    if (sceneChanged || (minimized && stateChanged)) syncMotion();
    else if (canDrawHome()) showSkillForm(skill);
  }

  function changePreference() {
    if (reduceMotion.matches) clearEntrance();
    syncMotion();
  }

  const observer = new IntersectionObserver(([entry]) => {
    if (visible === entry.isIntersecting) return;
    visible = entry.isIntersecting;
    syncMotion();
  });
  observer.observe(panel);
  const leave = () => releaseGaze();
  panel.addEventListener('pointermove', pointerMove);
  panel.addEventListener('pointerleave', leave);
  window.addEventListener('blur', leave);
  document.addEventListener('visibilitychange', syncMotion);
  reduceMotion.addEventListener('change', changePreference);

  function destroy() {
    destroyed = true;
    cancelAnimationFrame(beat);
    observer.disconnect();
    panel.removeEventListener('pointermove', pointerMove);
    panel.removeEventListener('pointerleave', leave);
    window.removeEventListener('blur', leave);
    document.removeEventListener('visibilitychange', syncMotion);
    reduceMotion.removeEventListener('change', changePreference);
    clearEntrance();
    forms.clear();
    book.clear();
  }
  return { update, destroy };
}
