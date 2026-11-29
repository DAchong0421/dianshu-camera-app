(function (global) {
  'use strict';

  const Dianshu = global.Dianshu = global.Dianshu || {};

  function buildIntegral(src, w, h) {
    const stride = w + 1;
    const sat = new Float64Array(stride * (h + 1));
    for (let y = 0; y < h; y++) {
      let rowSum = 0;
      const srcOff = y * w;
      const satOff = (y + 1) * stride;
      const prevOff = y * stride;
      for (let x = 0; x < w; x++) {
        rowSum += src[srcOff + x];
        sat[satOff + x + 1] = sat[prevOff + x + 1] + rowSum;
      }
    }
    return sat;
  }

  function boxSum(sat, stride, w, h, x0, y0, x1, y1) {
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 >= w) x1 = w - 1;
    if (y1 >= h) y1 = h - 1;
    if (x1 < x0 || y1 < y0) return 0;
    return (
      sat[(y1 + 1) * stride + (x1 + 1)] -
      sat[y0 * stride + (x1 + 1)] -
      sat[(y1 + 1) * stride + x0] +
      sat[y0 * stride + x0]
    );
  }

  function boxMean(sat, stride, w, h, cx, cy, r) {
    const x0 = Math.max(0, cx - r);
    const y0 = Math.max(0, cy - r);
    const x1 = Math.min(w - 1, cx + r);
    const y1 = Math.min(h - 1, cy + r);
    const area = (x1 - x0 + 1) * (y1 - y0 + 1);
    return boxSum(sat, stride, w, h, x0, y0, x1, y1) / area;
  }

  const SPOKES_8 = [
    [1, 0], [0.7071, 0.7071], [0, 1], [-0.7071, 0.7071],
    [-1, 0], [-0.7071, -0.7071], [0, -1], [0.7071, -0.7071]
  ];

  function sortReadingOrder(points, rowBand) {
    if (points.length <= 1) return points;
    const band = Math.max(10, rowBand || 24);
    const sorted = points.slice().sort((a, b) => a.y - b.y);
    const rows = [];
    for (const p of sorted) {
      let placed = false;
      for (const row of rows) {
        if (Math.abs(p.y - row.meanY) <= band * 0.68) {
          row.items.push(p);
          row.meanY = (row.meanY * (row.items.length - 1) + p.y) / row.items.length;
          placed = true;
          break;
        }
      }
      if (!placed) rows.push({ meanY: p.y, items: [p] });
    }
    rows.sort((a, b) => a.meanY - b.meanY);
    const out = [];
    for (const row of rows) {
      row.items.sort((a, b) => a.x - b.x);
      for (const item of row.items) out.push(item);
    }
    return out;
  }

  function runSinglePolarity(sat, smooth, w, h, scales, polarity, minContrast) {
    const stride = w + 1;
    const isBright = polarity === 'bright';
    const candidates = [];

    for (const r of scales) {
      const rIn = Math.max(2, Math.round(r * 0.62));
      const rOut = Math.max(rIn + 2, Math.round(r * 1.42));
      const pad = Math.max(rIn + 1, Math.round(r * 0.85));
      const gridStep = r >= 14 ? 2 : 1;
      const gw = Math.ceil(w / gridStep);
      const gh = Math.ceil(h / gridStep);
      const resp = new Float32Array(gw * gh);

      for (let gy = 0; gy < gh; gy++) {
        const y = gy * gridStep;
        if (y < pad || y >= h - pad) continue;
        const rowOff = gy * gw;
        for (let gx = 0; gx < gw; gx++) {
          const x = gx * gridStep;
          if (x < pad || x >= w - pad) continue;

          const x0i = Math.max(0, x - rIn);
          const y0i = Math.max(0, y - rIn);
          const x1i = Math.min(w - 1, x + rIn);
          const y1i = Math.min(h - 1, y + rIn);
          const areaIn = (x1i - x0i + 1) * (y1i - y0i + 1);
          const sumIn = boxSum(sat, stride, w, h, x0i, y0i, x1i, y1i);
          const meanIn = sumIn / areaIn;

          const x0o = Math.max(0, x - rOut);
          const y0o = Math.max(0, y - rOut);
          const x1o = Math.min(w - 1, x + rOut);
          const y1o = Math.min(h - 1, y + rOut);
          const areaOut = (x1o - x0o + 1) * (y1o - y0o + 1);
          const ringArea = Math.max(1, areaOut - areaIn);
          const sumOut = boxSum(sat, stride, w, h, x0o, y0o, x1o, y1o);
          const meanRing = (sumOut - sumIn) / ringArea;

          const diff = isBright ? (meanIn - meanRing) : (meanRing - meanIn);
          if (diff > minContrast) {
            resp[rowOff + gx] = diff;
          }
        }
      }

      // Local peak detection + 8-spoke radial encirclement & inner solidity verification
      const nmsRadG = Math.max(2, Math.round((r * 0.65) / gridStep));
      const spokeDist1 = r * 1.05;
      const spokeDist2 = r * 1.3;
      const innerSampleDist = Math.max(1, r * 0.42);
      const minRadialHits = isBright ? 6 : 7;

      for (let gy = nmsRadG; gy < gh - nmsRadG; gy++) {
        for (let gx = nmsRadG; gx < gw - nmsRadG; gx++) {
          const val = resp[gy * gw + gx];
          if (val <= minContrast) continue;

          let isPeak = true;
          for (let dy = -nmsRadG; dy <= nmsRadG && isPeak; dy++) {
            const off = (gy + dy) * gw;
            for (let dx = -nmsRadG; dx <= nmsRadG; dx++) {
              if (dx === 0 && dy === 0) continue;
              if (resp[off + gx + dx] > val) {
                isPeak = false;
                break;
              }
            }
          }
          if (!isPeak) continue;

          const cx = gx * gridStep;
          const cy = gy * gridStep;
          const centerMean = boxMean(sat, stride, w, h, cx, cy, Math.max(1, Math.round(r * 0.32)));

          // 8-spoke radial boundary check: measures 360-degree enclosure
          // (Rejects straight edges and triangular inter-pipe gaps that open into dark cusps)
          const spokeDiffs = [];
          let radialHits = 0;
          let spokeContrastSum = 0;

          for (let k = 0; k < 8; k++) {
            const sx1 = Math.round(cx + SPOKES_8[k][0] * spokeDist1);
            const sy1 = Math.round(cy + SPOKES_8[k][1] * spokeDist1);
            const sx2 = Math.round(cx + SPOKES_8[k][0] * spokeDist2);
            const sy2 = Math.round(cy + SPOKES_8[k][1] * spokeDist2);

            if (sx1 < 1 || sx1 >= w - 1 || sy1 < 1 || sy1 >= h - 1) continue;
            const v1 = smooth[sy1 * w + sx1];
            const v2 = (sx2 >= 1 && sx2 < w - 1 && sy2 >= 1 && sy2 < h - 1) ? smooth[sy2 * w + sx2] : v1;
            const spokeVal = isBright ? Math.min(v1, v2) : Math.max(v1, v2);
            const sDiff = isBright ? (centerMean - spokeVal) : (spokeVal - centerMean);
            spokeDiffs.push(sDiff);
            if (sDiff > val * 0.30) {
              radialHits++;
              spokeContrastSum += sDiff;
            }
          }

          if (spokeDiffs.length < 7 || radialHits < minRadialHits) continue;

          // Check weakest & 2nd-weakest spoke: true enclosed cross-sections (especially hollow pipes)
          // must maintain wall/gap contrast nearly all the way around 360 degrees
          spokeDiffs.sort((a, b) => a - b);
          const weakest = spokeDiffs[0];
          const secondWeakest = spokeDiffs[1];
          if (!isBright && (weakest < val * 0.22 || secondWeakest < val * 0.42)) continue;
          if (isBright && secondWeakest < val * 0.14) continue;

          // Inner solidity check:
          // - Bright bars: reject thin text strokes, straps, and speckle noise
          // - Hollow pipes: verify a genuinely circular dark interior (at 0.56*r all around)
          //   so tiny triangular inter-pipe gaps (pinched by 3 bright walls) are rejected
          let solidHits = 0;
          const innerCheckR = isBright ? innerSampleDist : Math.max(2, r * 0.56);
          const innerStep = isBright ? 2 : 1; // 4 pts for bright, all 8 pts for hollow pipe
          const midThresh = isBright ? (centerMean - val * 0.52) : (centerMean + val * 0.42);
          for (let k = 0; k < 8; k += innerStep) {
            const ix = Math.round(cx + SPOKES_8[k][0] * innerCheckR);
            const iy = Math.round(cy + SPOKES_8[k][1] * innerCheckR);
            if (ix < 0 || ix >= w || iy < 0 || iy >= h) continue;
            const iv = smooth[iy * w + ix];
            if (isBright ? (iv >= midThresh) : (iv <= midThresh)) {
              solidHits++;
            }
          }
          if (isBright ? (solidHits < 3) : (solidHits < 7)) continue;

          const radialFactor = 0.5 + 0.5 * (radialHits / 8);
          const enclosureBonus = Math.max(0, secondWeakest) * 0.25;
          const sizeBonus = isBright ? 1.0 : Math.pow(Math.min(r, 24) / 10, 0.35);
          const score = (val * radialFactor + (spokeContrastSum / 8) * 0.15 + enclosureBonus) * sizeBonus;
          candidates.push({ x: cx, y: cy, r, score, radialHits, polarity });
        }
      }
    }

    return candidates;
  }

  function nmsCandidates(cands, distFactor) {
    const sorted = cands.slice().sort((a, b) => b.score - a.score);
    const kept = [];
    for (const c of sorted) {
      let overlap = false;
      for (const k of kept) {
        const minDist = Math.max(5, Math.min(c.r, k.r) * distFactor);
        const dx = c.x - k.x;
        const dy = c.y - k.y;
        if (dx * dx + dy * dy < minDist * minDist) {
          overlap = true;
          break;
        }
      }
      if (!overlap) kept.push(c);
    }
    return kept;
  }

  /**
   * Offline Steel Cross-Section Detector.
   * @param {HTMLImageElement|HTMLCanvasElement} image
   * @param {Object} options { steelType: 'rebar'|'pipe'|'square', sensitivity: 15..95, sizeHint: 0..60, roi: {x,y,w,h}|null }
   * @returns {{ points: Array<{x:number,y:number}>, estimatedRadius: number, elapsedMs: number }}
   */
  function detectOffline(image, options) {
    const t0 = performance.now();
    const opts = options || {};
    const steelType = opts.steelType || 'rebar';
    const sensitivity = Math.max(15, Math.min(95, Number(opts.sensitivity ?? 58)));
    const sizeHint = Math.max(0, Math.min(60, Number(opts.sizeHint ?? 0)));

    const imgW = image.naturalWidth || image.width;
    const imgH = image.naturalHeight || image.height;
    const roi = opts.roi && opts.roi.w >= 20 && opts.roi.h >= 20
      ? {
        x: Math.max(0, Math.floor(opts.roi.x)),
        y: Math.max(0, Math.floor(opts.roi.y)),
        w: Math.min(imgW - Math.floor(opts.roi.x), Math.ceil(opts.roi.w)),
        h: Math.min(imgH - Math.floor(opts.roi.y), Math.ceil(opts.roi.h))
      }
      : { x: 0, y: 0, w: imgW, h: imgH };

    // Downsample working region to max 640px for fast <180ms mobile execution
    const maxWork = 640;
    const workScale = Math.min(1, maxWork / Math.max(roi.w, roi.h));
    const w = Math.max(32, Math.round(roi.w * workScale));
    const h = Math.max(32, Math.round(roi.h * workScale));

    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    const ctx = off.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, roi.x, roi.y, roi.w, roi.h, 0, 0, w, h);
    const rgba = ctx.getImageData(0, 0, w, h).data;

    // Luminance array
    const gray = new Float32Array(w * h);
    for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
      gray[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
    }

    // Build integral image of raw gray for light smoothing & local illumination normalization
    const rawSat = buildIntegral(gray, w, h);
    const stride = w + 1;
    const bgRad = Math.max(26, Math.round(Math.min(w, h) * 0.16));
    const smooth = new Float32Array(w * h);

    for (let y = 0; y < h; y++) {
      const offY = y * w;
      for (let x = 0; x < w; x++) {
        const localSmooth = boxMean(rawSat, stride, w, h, x, y, 1);
        const bg = boxMean(rawSat, stride, w, h, x, y, bgRad);
        const norm = Math.max(0, Math.min(255, 128 + (localSmooth - bg) * 1.25));
        smooth[offY + x] = 0.62 * localSmooth + 0.38 * norm;
      }
    }

    const sat = buildIntegral(smooth, w, h);
    const minDim = Math.min(w, h);

    // Choose candidate scales
    let scales = [];
    if (sizeHint > 0) {
      const targetR = Math.max(4, Math.min(54, Math.round(4 + (sizeHint / 60) * Math.min(48, minDim * 0.13))));
      scales = [
        Math.max(4, Math.round(targetR * 0.82)),
        targetR,
        Math.min(56, Math.round(targetR * 1.22))
      ];
      scales = Array.from(new Set(scales));
    } else {
      const rMin = Math.max(5, Math.round(minDim * 0.017));
      const rMax = Math.min(44, Math.round(minDim * 0.092));
      let cur = rMin;
      while (cur <= rMax) {
        scales.push(Math.round(cur));
        cur = Math.max(cur + 1.5, cur * 1.22);
      }
      scales = Array.from(new Set(scales));
    }

    const minRawContrast = Math.max(5, 14 - sensitivity * 0.09);
    let rawCands = [];

    if (steelType === 'rebar') {
      rawCands = runSinglePolarity(sat, smooth, w, h, scales, 'bright', minRawContrast);
    } else if (steelType === 'pipe') {
      rawCands = runSinglePolarity(sat, smooth, w, h, scales, 'dark', minRawContrast);
    } else {
      // Square / mixed: evaluate both bright faces and dark hollow tubes, pick stronger consistent group
      const brightCands = runSinglePolarity(sat, smooth, w, h, scales, 'bright', minRawContrast);
      const darkCands = runSinglePolarity(sat, smooth, w, h, scales, 'dark', minRawContrast);
      const brightScore = brightCands.slice().sort((a, b) => b.score - a.score).slice(0, 30).reduce((s, c) => s + c.score, 0);
      const darkScore = darkCands.slice().sort((a, b) => b.score - a.score).slice(0, 30).reduce((s, c) => s + c.score, 0);
      rawCands = brightScore >= darkScore * 0.9 ? brightCands : darkCands;
    }

    if (!rawCands.length) {
      return { points: [], estimatedRadius: 0, elapsedMs: Math.round(performance.now() - t0) };
    }

    // Dominant scale consensus when sizeHint is Auto
    let filtered = rawCands;
    if (sizeHint === 0 && scales.length > 2) {
      const scaleEnergy = new Map();
      for (const s of scales) scaleEnergy.set(s, 0);

      // Run per-scale NMS and score by crispness * sqrt(count) * radius^0.45
      // so numerous tiny inter-bar gaps never outvote true steel bar cross-sections
      for (const s of scales) {
        const atScale = nmsCandidates(rawCands.filter(c => c.r === s), 1.45);
        if (!atScale.length) continue;
        const top = atScale.slice(0, 60);
        const meanScore = top.reduce((acc, c) => acc + c.score * (c.radialHits >= 7 ? 1.15 : 0.85), 0) / top.length;
        const countBonus = Math.sqrt(Math.min(top.length, 45));
        const scaleWeight = Math.pow(Math.min(s, 28) / 10, 0.48);
        scaleEnergy.set(s, meanScore * countBonus * scaleWeight);
      }

      let bestScale = scales[0];
      let bestEnergy = -1;
      for (const [s, e] of scaleEnergy.entries()) {
        if (e > bestEnergy) {
          bestEnergy = e;
          bestScale = s;
        }
      }
      filtered = rawCands.filter(c => c.r >= bestScale * 0.68 && c.r <= bestScale * 1.45);
    }

    // Greedy NMS across kept scales
    // Hollow pipes have metallic walls around each dark hole, so adjacent pipe centers are
    // geometrically separated by >= 2.2 * r_hole (suppressing inter-pipe triangular cavities at ~1.6 * r_hole)
    const nmsFactor = steelType === 'pipe' ? 2.15 : 1.45;
    const nmsed = nmsCandidates(filtered, nmsFactor);
    if (!nmsed.length) {
      return { points: [], estimatedRadius: 0, elapsedMs: Math.round(performance.now() - t0) };
    }

    // Robust score thresholding controlled by sensitivity slider (15..95)
    const scoresDesc = nmsed.map(c => c.score).sort((a, b) => b - a);
    const refIdx = Math.min(scoresDesc.length - 1, Math.max(0, Math.floor(scoresDesc.length * 0.15)));
    const refScore = scoresDesc[refIdx];
    const relRatio = 0.66 - ((sensitivity - 15) / 80) * 0.48; // 0.66 down to 0.18
    const scoreThresh = Math.max(minRawContrast * 1.15, refScore * relRatio);

    const accepted = nmsed.filter(c => c.score >= scoreThresh);
    const medianR = accepted.length
      ? accepted.map(c => c.r).sort((a, b) => a - b)[Math.floor(accepted.length / 2)]
      : 12;

    // Map back to original image pixel coordinates & sort in natural reading order
    const mapped = accepted.map(c => ({
      x: roi.x + (c.x + 0.5) / workScale,
      y: roi.y + (c.y + 0.5) / workScale
    }));

    const ordered = sortReadingOrder(mapped, (medianR / workScale) * 1.45);

    return {
      points: ordered,
      estimatedRadius: Math.round(medianR / workScale),
      elapsedMs: Math.round(performance.now() - t0)
    };
  }

  /**
   * Generate a realistic synthetic steel cross-section bundle for immediate testing/demo.
   * Supports 'rebar' (61 solid metallic ribbed steel bars) and 'pipe' (37 hollow steel pipes).
   */
  function generateDemoSteelImage(steelType) {
    const w = 1200;
    const h = 900;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');

    // Industrial yard / concrete background with mild lighting gradient
    const bgGrad = ctx.createLinearGradient(0, 0, w, h);
    bgGrad.addColorStop(0, '#3a3f3c');
    bgGrad.addColorStop(0.5, '#2b302d');
    bgGrad.addColorStop(1, '#1c201e');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    // Subtle concrete texture noise
    for (let i = 0; i < 1600; i++) {
      const nx = Math.random() * w;
      const ny = Math.random() * h;
      const a = Math.random() * 0.08;
      ctx.fillStyle = Math.random() > 0.5 ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${a})`;
      ctx.fillRect(nx, ny, 3, 3);
    }

    // Steel bundle bed / dark gap shadow behind the bundle
    const cx = w * 0.5;
    const cy = h * 0.51;
    const isPipe = steelType === 'pipe';
    const rings = isPipe ? 3 : 4; // 3 rings = 37 pipes, 4 rings = 61 rebar bars!
    const radius = isPipe ? 42 : 34;
    const spacing = radius * 2.12;

    // Dark shadow cavity under the steel bundle
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, (rings + 0.85) * spacing, 0, Math.PI * 2);
    ctx.fillStyle = '#0d100f';
    ctx.fill();
    ctx.restore();

    // Generate hexagonal packing centers with realistic tiny jitter
    const centers = [];
    for (let q = -rings; q <= rings; q++) {
      const r1 = Math.max(-rings, -q - rings);
      const r2 = Math.min(rings, -q + rings);
      for (let r = r1; r <= r2; r++) {
        const px = cx + spacing * (q + r * 0.5) + (Math.random() - 0.5) * 4;
        const py = cy + spacing * (r * Math.sqrt(3) / 2) + (Math.random() - 0.5) * 4;
        centers.push({ x: px, y: py });
      }
    }

    // Draw strapping band hint around bundle
    ctx.save();
    ctx.strokeStyle = '#6c7a72';
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.arc(cx, cy, (rings + 0.62) * spacing, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // Draw each steel bar or hollow pipe cross-section
    for (const p of centers) {
      const br = radius * (0.95 + Math.random() * 0.08);
      if (isPipe) {
        // Metallic pipe wall
        const wallGrad = ctx.createRadialGradient(p.x - br * 0.25, p.y - br * 0.25, br * 0.45, p.x, p.y, br);
        wallGrad.addColorStop(0, '#eef3f0');
        wallGrad.addColorStop(0.75, '#b6c2bc');
        wallGrad.addColorStop(1, '#58635e');
        ctx.beginPath();
        ctx.arc(p.x, p.y, br, 0, Math.PI * 2);
        ctx.fillStyle = wallGrad;
        ctx.fill();

        // Dark hollow pipe interior
        const innerR = br * 0.62;
        const holeGrad = ctx.createRadialGradient(p.x + innerR * 0.15, p.y + innerR * 0.15, 2, p.x, p.y, innerR);
        holeGrad.addColorStop(0, '#070909');
        holeGrad.addColorStop(0.8, '#161b19');
        holeGrad.addColorStop(1, '#2f3834');
        ctx.beginPath();
        ctx.arc(p.x, p.y, innerR, 0, Math.PI * 2);
        ctx.fillStyle = holeGrad;
        ctx.fill();
      } else {
        // Rebar / round bar metallic end face with slight rust/light variation
        const lightShift = (Math.random() - 0.5) * 28;
        const base = Math.round(178 + lightShift);
        const rust = Math.random() > 0.72 ? 18 : 0;
        const grad = ctx.createRadialGradient(p.x - br * 0.28, p.y - br * 0.28, br * 0.1, p.x, p.y, br);
        grad.addColorStop(0, `rgb(${Math.min(245, base + 42)}, ${Math.min(240, base + 36 - rust)}, ${Math.min(235, base + 32 - rust * 1.4)})`);
        grad.addColorStop(0.7, `rgb(${base}, ${base - rust}, ${base - rust * 1.3})`);
        grad.addColorStop(1, `rgb(${Math.max(55, base - 72)}, ${Math.max(50, base - 78)}, ${Math.max(48, base - 82)})`);

        ctx.beginPath();
        ctx.arc(p.x, p.y, br, 0, Math.PI * 2);
        ctx.fillStyle = grad;
        ctx.fill();

        // Subtle shear cut line across steel face
        ctx.strokeStyle = 'rgba(30, 35, 32, 0.22)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(p.x - br * 0.55, p.y - br * 0.15);
        ctx.lineTo(p.x + br * 0.55, p.y + br * 0.15);
        ctx.stroke();
      }
    }

    // Subtle label in corner of sample image
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.font = '600 20px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.fillText(`示例图：${isPipe ? '空心钢管' : '螺纹钢捆'}（实际共 ${centers.length} 支）`, 26, 42);

    return {
      dataUrl: c.toDataURL('image/jpeg', 0.92),
      groundTruth: centers.length,
      steelType: isPipe ? 'pipe' : 'rebar'
    };
  }

  Dianshu.Detector = {
    detectOffline,
    generateDemoSteelImage,
    sortReadingOrder
  };
})(window);
