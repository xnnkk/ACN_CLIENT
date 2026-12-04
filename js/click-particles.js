/* ACN Click Particles — 全站点击粒子
 * 点击处随机喷出 5~10 个粒子，带重力/空气阻力/旋转/四边反弹物理；
 * 全局最多同时 50 个，每个存活 2~4 秒；素材为 26 张白色粒子图。
 * 碰撞按 PNG 实际非透明像素的凸包计算，透明部分不参与边界判定。
 * 不拦截、不修改任何页面事件，粒子层 pointer-events:none。
 */
(function () {
  'use strict';

  // 素材路径按脚本自身位置推导，主站根路径与 GitHub Pages 子路径通用
  var ASSET_BASE = '/assets/particles/';
  try {
    var sc = document.currentScript;
    if (sc && sc.src) {
      var dir = sc.src.replace(/\/[^/]*\?[^/]*$/, '').replace(/\/[^/]*$/, '');
      if (/\/js\/?$/.test(dir)) dir = dir.replace(/\/js\/?$/, '');
      if (dir) ASSET_BASE = dir + '/assets/particles/';
    }
  } catch (e) {}

  var IMAGES = [];
  for (var i = 0; i < 26; i++) {
    IMAGES.push(ASSET_BASE + 'sga_' + String.fromCharCode(97 + i) + '.png');
  }

  var MAX = 50;
  var MIN_PER_CLICK = 5;
  var MAX_PER_CLICK = 10;
  var MIN_LIFE = 2000;
  var MAX_LIFE = 4000;
  var GRAVITY = 0.00035;   // px/ms²
  var DRAG = 0.994;        // 每 16ms 的速度保留系数
  var FLOOR_BOUNCE = 0.42; // 触底反弹系数

  var layer = null;
  var particles = [];
  var raf = 0;
  var last = 0;
  var preloaded = [];
  var hulls = Object.create(null); // src -> 非透明像素凸包（归一化到 [-0.5,0.5]）

  function rand(a, b) { return a + Math.random() * (b - a); }

  // 从 PNG 的实际非透明像素提取凸包。凸包顶点在任意旋转/缩放下仍决定屏幕极值，
  // 因此用它做碰撞等价于像素级检测，且每帧只需遍历少量顶点。
  function buildHull(img) {
    try {
      var cw = img.naturalWidth, ch = img.naturalHeight;
      if (!cw || !ch) return null;
      var c = document.createElement('canvas');
      c.width = cw; c.height = ch;
      var ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      var data = ctx.getImageData(0, 0, cw, ch).data;
      var pts = [];
      var step = Math.max(1, Math.floor(Math.min(cw, ch) / 256)); // 采样步长，凸包精度足够
      for (var y = 0; y < ch; y += step) {
        for (var x = 0; x < cw; x += step) {
          if (data[(y * cw + x) * 4 + 3] > 16) pts.push([x, y]);
        }
      }
      if (pts.length < 3) return null;
      pts.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; });
      function cross(o, a, b) {
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
      }
      var lower = [], upper = [], i;
      for (i = 0; i < pts.length; i++) {
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], pts[i]) <= 0) lower.pop();
        lower.push(pts[i]);
      }
      for (i = pts.length - 1; i >= 0; i--) {
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pts[i]) <= 0) upper.pop();
        upper.push(pts[i]);
      }
      lower.pop(); upper.pop();
      return lower.concat(upper).map(function (p) {
        return { x: p[0] / cw - 0.5, y: p[1] / ch - 0.5 };
      });
    } catch (e) { return null; }
  }

  function preload() {
    for (var i = 0; i < IMAGES.length; i++) {
      (function (src) {
        var img = new Image();
        img.onload = function () { hulls[src] = buildHull(img); };
        img.src = src;
        preloaded.push(img);
      })(IMAGES[i]);
    }
  }

  // 按粒子当前位置/旋转/缩放，返回实际有色区域的屏幕包围盒
  function particleBounds(p, scale) {
    var hull = hulls[p.src];
    if (!hull) {
      var r = p.size * 0.5 * scale * 1.15; // 轮廓未就绪时回退到保守外接圆
      return { minX: p.x - r, maxX: p.x + r, minY: p.y - r, maxY: p.y + r };
    }
    var a = p.rot * Math.PI / 180;
    var cos = Math.cos(a), sin = Math.sin(a);
    var s = p.size * scale;
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (var i = 0; i < hull.length; i++) {
      var hx = hull[i].x * s, hy = hull[i].y * s;
      var x = p.x + hx * cos - hy * sin;
      var y = p.y + hx * sin + hy * cos;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return { minX: minX, maxX: maxX, minY: minY, maxY: maxY };
  }

  function ensureLayer() {
    if (layer) return layer;
    var css = document.createElement('style');
    css.textContent =
      '#acn-particles{position:fixed;inset:0;z-index:9999;pointer-events:none;overflow:hidden}' +
      '.acn-particle{position:absolute;left:0;top:0;pointer-events:none;' +
      'will-change:transform,opacity;user-select:none;-webkit-user-drag:none}';
    document.head.appendChild(css);
    layer = document.createElement('div');
    layer.id = 'acn-particles';
    document.body.appendChild(layer);
    return layer;
  }

  function spawn(x, y) {
    var host = ensureLayer();
    var n = MIN_PER_CLICK + Math.floor(Math.random() * (MAX_PER_CLICK - MIN_PER_CLICK + 1));
    for (var i = 0; i < n; i++) {
      if (particles.length >= MAX) {
        var old = particles.shift();
        if (old.el.parentNode) old.el.parentNode.removeChild(old.el);
      }
      var el = document.createElement('img');
      el.className = 'acn-particle';
      el.src = IMAGES[Math.floor(Math.random() * IMAGES.length)];
      el.alt = '';
      el.draggable = false;
      var size = rand(9, 19);
      el.style.width = size + 'px';
      el.style.height = size + 'px';
      host.appendChild(el);

      var angle = rand(0, Math.PI * 2);
      var speed = rand(0.04, 0.13);
      particles.push({
        el: el,
        x: x + rand(-6, 6),
        y: y + rand(-6, 6),
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - rand(0.12, 0.28),
        rot: rand(0, 360),
        vr: rand(-0.36, 0.36),
        size: size,
        age: 0,
        life: rand(MIN_LIFE, MAX_LIFE)
      });
    }
    if (!raf) { last = performance.now(); raf = requestAnimationFrame(tick); }
  }

  function tick(now) {
    var dt = Math.min(now - last, 48);
    last = now;
    var w = window.innerWidth;
    var h = window.innerHeight;
    var damp = Math.pow(DRAG, dt / 16);

    for (var i = particles.length - 1; i >= 0; i--) {
      var p = particles[i];
      p.age += dt;
      if (p.age >= p.life) {
        if (p.el.parentNode) p.el.parentNode.removeChild(p.el);
        particles.splice(i, 1);
        continue;
      }

      p.vy += GRAVITY * dt;
      p.vx *= damp;
      p.vy *= damp;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.rot += p.vr * dt;

      var t = p.age / p.life;
      var fadeIn = Math.min(1, p.age / 140);
      var fadeOut = t > 0.6 ? 1 - (t - 0.6) / 0.4 : 1;
      var alpha = Math.max(0, fadeIn * fadeOut * 0.9);
      var scale = 0.55 + 0.45 * fadeIn + t * 0.25;

      // 四边反弹：只对 PNG 实际有色区域做边界判定，透明部分不参与碰撞
      var b = particleBounds(p, scale);
      var bw = b.maxX - b.minX, bh = b.maxY - b.minY;
      if (bw >= w) { p.x += w / 2 - (b.minX + bw / 2); p.vx = 0; }
      else if (b.minX < 0) { p.x -= b.minX; if (p.vx < 0) { p.vx = -p.vx * FLOOR_BOUNCE; p.vy *= 0.82; } }
      else if (b.maxX > w) { p.x -= b.maxX - w; if (p.vx > 0) { p.vx = -p.vx * FLOOR_BOUNCE; p.vy *= 0.82; } }
      // X 平移后 Y 边界不变，直接复用
      if (bh >= h) { p.y += h / 2 - (b.minY + bh / 2); p.vy = 0; }
      else if (b.minY < 0) { p.y -= b.minY; if (p.vy < 0) { p.vy = -p.vy * FLOOR_BOUNCE; p.vx *= 0.82; } }
      else if (b.maxY > h) { p.y -= b.maxY - h; if (p.vy > 0) { p.vy = -p.vy * FLOOR_BOUNCE; p.vx *= 0.82; } }

      p.el.style.transform =
        'translate3d(' + (p.x - p.size / 2).toFixed(1) + 'px,' +
        (p.y - p.size / 2).toFixed(1) + 'px,0) rotate(' +
        p.rot.toFixed(1) + 'deg) scale(' + scale.toFixed(3) + ')';
      p.el.style.opacity = alpha.toFixed(3);
    }

    raf = particles.length ? requestAnimationFrame(tick) : 0;
  }

  document.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    spawn(e.clientX, e.clientY);
  }, { passive: true });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', preload, { once: true });
  } else {
    preload();
  }
})();
