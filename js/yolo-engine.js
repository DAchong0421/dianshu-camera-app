(function (global) {
  'use strict';

  const Dianshu = global.Dianshu = global.Dianshu || {};

  const MODEL_URL = './models/rebar-yolo11n.onnx';
  const INPUT_SIZE = 640;
  const MAX_DETECTIONS = 800; // Explicitly > 325 bars (avoids default 300 cap)

  let sessionPromise = null;
  let sessionMeta = { inputName: 'images', outputName: 'output0', inputSize: INPUT_SIZE };

  function isAvailable() {
    return typeof global.ort !== 'undefined';
  }

  async function ensureSession(onProgress) {
    if (!isAvailable()) {
      throw new Error('本地 ONNX 推理引擎未加载，请刷新页面重试');
    }
    if (sessionPromise) return sessionPromise;

    sessionPromise = (async () => {
      const ort = global.ort;
      ort.env.wasm.wasmPaths = new URL('./vendor/ort/', global.location.href).href;
      ort.env.wasm.numThreads = 1; // Works without COOP/COEP headers on GitHub Pages & iOS Safari
      ort.env.wasm.simd = true;

      if (onProgress) onProgress('正在加载本地 YOLO 钢筋模型（首次约 10MB，之后离线秒开）…');

      const resp = await fetch(MODEL_URL);
      if (!resp.ok) {
        throw new Error(`无法加载本地钢筋模型 (${resp.status})`);
      }
      const buffer = await resp.arrayBuffer();

      if (onProgress) onProgress('正在初始化神经网络引擎…');
      const session = await ort.InferenceSession.create(buffer, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all'
      });

      sessionMeta.inputName = session.inputNames[0] || 'images';
      sessionMeta.outputName = session.outputNames[0] || 'output0';
      return session;
    })().catch(err => {
      sessionPromise = null;
      throw err;
    });

    return sessionPromise;
  }

  function letterboxToTensor(image, cropBox, size) {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d', { willReadFrequently: true });

    // Standard YOLO letterbox gray padding (114, 114, 114)
    ctx.fillStyle = 'rgb(114, 114, 114)';
    ctx.fillRect(0, 0, size, size);

    const scale = Math.min(size / cropBox.w, size / cropBox.h);
    const newW = Math.round(cropBox.w * scale);
    const newH = Math.round(cropBox.h * scale);
    const padX = Math.floor((size - newW) / 2);
    const padY = Math.floor((size - newH) / 2);

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, cropBox.x, cropBox.y, cropBox.w, cropBox.h, padX, padY, newW, newH);

    const imgData = ctx.getImageData(0, 0, size, size).data;
    const plane = size * size;
    const floatData = new Float32Array(3 * plane);
    const inv255 = 1 / 255;

    for (let i = 0, p = 0; i < plane; i++, p += 4) {
      floatData[i] = imgData[p] * inv255;
      floatData[plane + i] = imgData[p + 1] * inv255;
      floatData[2 * plane + i] = imgData[p + 2] * inv255;
    }

    return {
      tensor: new global.ort.Tensor('float32', floatData, [1, 3, size, size]),
      scale,
      padX,
      padY
    };
  }

  function parseYoloOutput(outputTensor, cropBox, scale, padX, padY, confThresh) {
    const data = outputTensor.data;
    const dims = outputTensor.dims; // Usually [1, 5, 8400] for single-class YOLOv8/11
    const boxes = [];

    if (dims.length === 3 && dims[1] <= 12 && dims[2] > dims[1]) {
      // Layout: [1, C, N] where C = 4 + numClasses
      const C = dims[1];
      const N = dims[2];
      const numClasses = C - 4;

      for (let i = 0; i < N; i++) {
        let bestConf = data[4 * N + i];
        for (let c = 1; c < numClasses; c++) {
          const v = data[(4 + c) * N + i];
          if (v > bestConf) bestConf = v;
        }
        if (bestConf < confThresh) continue;

        const cx = data[i];
        const cy = data[N + i];
        const bw = data[2 * N + i];
        const bh = data[3 * N + i];

        const x1 = cropBox.x + (cx - bw * 0.5 - padX) / scale;
        const y1 = cropBox.y + (cy - bh * 0.5 - padY) / scale;
        const x2 = cropBox.x + (cx + bw * 0.5 - padX) / scale;
        const y2 = cropBox.y + (cy + bh * 0.5 - padY) / scale;
        const w = x2 - x1;
        const h = y2 - y1;
        if (w < 2 || h < 2) continue;

        boxes.push({
          x1, y1, x2, y2,
          cx: (x1 + x2) * 0.5,
          cy: (y1 + y2) * 0.5,
          w, h,
          conf: bestConf
        });
      }
    } else if (dims.length === 3 && dims[2] <= 12) {
      // Layout: [1, N, C]
      const N = dims[1];
      const C = dims[2];
      const numClasses = C - 4;
      for (let i = 0; i < N; i++) {
        const off = i * C;
        let bestConf = data[off + 4];
        for (let c = 1; c < numClasses; c++) {
          const v = data[off + 4 + c];
          if (v > bestConf) bestConf = v;
        }
        if (bestConf < confThresh) continue;
        const cx = data[off];
        const cy = data[off + 1];
        const bw = data[off + 2];
        const bh = data[off + 3];
        const x1 = cropBox.x + (cx - bw * 0.5 - padX) / scale;
        const y1 = cropBox.y + (cy - bh * 0.5 - padY) / scale;
        const x2 = cropBox.x + (cx + bw * 0.5 - padX) / scale;
        const y2 = cropBox.y + (cy + bh * 0.5 - padY) / scale;
        const w = x2 - x1;
        const h = y2 - y1;
        if (w < 2 || h < 2) continue;
        boxes.push({
          x1, y1, x2, y2,
          cx: (x1 + x2) * 0.5,
          cy: (y1 + y2) * 0.5,
          w, h,
          conf: bestConf
        });
      }
    }

    return boxes;
  }

  function iou(a, b) {
    const ix1 = Math.max(a.x1, b.x1);
    const iy1 = Math.max(a.y1, b.y1);
    const ix2 = Math.min(a.x2, b.x2);
    const iy2 = Math.min(a.y2, b.y2);
    const iw = Math.max(0, ix2 - ix1);
    const ih = Math.max(0, iy2 - iy1);
    const inter = iw * ih;
    if (inter <= 0) return 0;
    const union = a.w * a.h + b.w * b.h - inter;
    return union > 0 ? inter / union : 0;
  }

  function nmsBoxes(boxes, iouThresh = 0.45, maxDet = MAX_DETECTIONS) {
    const sorted = boxes.slice().sort((a, b) => b.conf - a.conf);
    const kept = [];
    for (const box of sorted) {
      let dup = false;
      for (const k of kept) {
        if (iou(box, k) > iouThresh) {
          dup = true;
          break;
        }
        // Also merge near-identical centers across tile overlap seams
        const minSide = Math.min(box.w, box.h, k.w, k.h);
        const dist = Math.hypot(box.cx - k.cx, box.cy - k.cy);
        if (dist < minSide * 0.48) {
          dup = true;
          break;
        }
      }
      if (!dup) {
        kept.push(box);
        if (kept.length >= maxDet) break;
      }
    }
    return kept;
  }

  function buildOverlappingTiles(roi, gridN = 2, overlap = 0.18) {
    const tiles = [];
    const tileW = roi.w / (gridN - (gridN - 1) * overlap);
    const tileH = roi.h / (gridN - (gridN - 1) * overlap);
    const stepX = gridN > 1 ? (roi.w - tileW) / (gridN - 1) : 0;
    const stepY = gridN > 1 ? (roi.h - tileH) / (gridN - 1) : 0;

    for (let gy = 0; gy < gridN; gy++) {
      for (let gx = 0; gx < gridN; gx++) {
        const x = roi.x + gx * stepX;
        const y = roi.y + gy * stepY;
        tiles.push({
          x,
          y,
          w: Math.min(tileW, roi.x + roi.w - x),
          h: Math.min(tileH, roi.y + roi.h - y),
          gx,
          gy,
          gridN
        });
      }
    }
    return tiles;
  }

  async function runSingleCrop(session, image, cropBox, confThresh) {
    const { tensor, scale, padX, padY } = letterboxToTensor(image, cropBox, sessionMeta.inputSize);
    const feeds = {};
    feeds[sessionMeta.inputName] = tensor;
    const results = await session.run(feeds);
    const out = results[sessionMeta.outputName] || results[Object.keys(results)[0]];
    const boxes = parseYoloOutput(out, cropBox, scale, padX, padY, confThresh);
    return nmsBoxes(boxes, 0.45, MAX_DETECTIONS);
  }

  /**
   * Run local offline YOLO rebar detection in browser via ONNX Runtime Web.
   * @param {HTMLImageElement|HTMLCanvasElement} image
   * @param {Object} options { sensitivity: 15..95, roi: {x,y,w,h}|null, denseMode: boolean, onProgress: fn }
   */
  async function detectRebarYOLO(image, options) {
    const t0 = performance.now();
    const opts = options || {};
    const sensitivity = Math.max(15, Math.min(95, Number(opts.sensitivity ?? 58)));
    const denseMode = !!opts.denseMode;
    const onProgress = opts.onProgress;

    // Map sensitivity (15..95) -> YOLO confidence threshold (0.57 down to 0.10)
    // Default sensitivity 58 => 0.30 (empirically optimal: 98.99% accuracy, MAE 1.33 on 36 site photos)
    const confThresh = Math.max(0.10, Math.min(0.60, 0.57 - ((sensitivity - 15) / 80) * 0.50));

    const session = await ensureSession(onProgress);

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

    let allBoxes = [];

    if (!denseMode) {
      if (onProgress) onProgress('YOLO 本地神经网络识别中…');
      await new Promise(r => setTimeout(r, 10));
      allBoxes = await runSingleCrop(session, image, roi, confThresh);
    } else {
      // 2x2 overlapping tiles for 150-350+ ultra-dense rebar bundles
      const tiles = buildOverlappingTiles(roi, 2, 0.2);
      for (let i = 0; i < tiles.length; i++) {
        if (onProgress) onProgress(`YOLO 超密分块识别 ${i + 1}/${tiles.length}…`);
        await new Promise(r => setTimeout(r, 10));
        const tile = tiles[i];
        const tileBoxes = await runSingleCrop(session, image, tile, confThresh);

        // Trim heavily truncated half-bars right on internal tile seams (neighbor tile sees them whole)
        const marginX = tile.w * 0.012;
        const marginY = tile.h * 0.012;
        for (const b of tileBoxes) {
          const onInternalLeft = tile.gx > 0 && b.x1 < tile.x + marginX;
          const onInternalRight = tile.gx < tile.gridN - 1 && b.x2 > tile.x + tile.w - marginX;
          const onInternalTop = tile.gy > 0 && b.y1 < tile.y + marginY;
          const onInternalBottom = tile.gy < tile.gridN - 1 && b.y2 > tile.y + tile.h - marginY;
          if (onInternalLeft || onInternalRight || onInternalTop || onInternalBottom) {
            b.conf *= 0.72; // Prefer complete box from adjacent overlapping tile during NMS
          }
          allBoxes.push(b);
        }
      }
      allBoxes = nmsBoxes(allBoxes, 0.42, MAX_DETECTIONS);
    }

    // Clamp to ROI bounds
    allBoxes = allBoxes.filter(b =>
      b.cx >= roi.x && b.cx <= roi.x + roi.w && b.cy >= roi.y && b.cy <= roi.y + roi.h
    );

    const medianH = allBoxes.length
      ? allBoxes.map(b => b.h).sort((a, b) => a - b)[Math.floor(allBoxes.length / 2)]
      : 24;

    const rawPts = allBoxes.map(b => ({ x: b.cx, y: b.cy }));
    const points = Dianshu.Detector
      ? Dianshu.Detector.sortReadingOrder(rawPts, medianH * 0.85)
      : rawPts;

    return {
      points,
      boxes: allBoxes,
      confThresh: Number(confThresh.toFixed(2)),
      elapsedMs: Math.round(performance.now() - t0)
    };
  }

  Dianshu.YoloEngine = {
    MODEL_URL,
    isAvailable,
    ensureSession,
    detectRebarYOLO
  };
})(window);
