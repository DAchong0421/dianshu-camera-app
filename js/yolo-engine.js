(function (global) {
  'use strict';

  const Dianshu = global.Dianshu = global.Dianshu || {};

  const MODELS = {
    fast26n: {
      id: 'fast26n',
      label: '极速 26n',
      shortName: 'YOLO26n-640',
      url: './models/rebar-yolo26n-640.onnx',
      inputSize: 640,
      sizeLabel: '9.4 MB',
      desc: '新一代 YOLO26 极速全规格（Φ10–Φ28mm，不到 1 秒）'
    },
    hd26n960: {
      id: 'hd26n960',
      label: '高密 960',
      shortName: 'YOLO26n-960',
      url: './models/rebar-yolo26n-960.onnx',
      inputSize: 960,
      sizeLabel: '9.6 MB',
      desc: '960px 高清全规格（专攻 250–400 支 Φ10/Φ12 细钢筋）'
    },
    flagship26s: {
      id: 'flagship26s',
      label: '旗舰 26s',
      shortName: 'YOLO26s-640',
      url: './models/rebar-yolo26s-640.onnx',
      inputSize: 640,
      sizeLabel: '36 MB',
      desc: '高容量旗舰版，强抗生锈、厂房暗光与复杂背景干扰'
    }
  };

  // Seamless migration from V1 YOLO11 model keys saved in localStorage
  const LEGACY_MAP = {
    fast640: 'fast26n',
    hd960: 'hd26n960',
    accS: 'flagship26s'
  };

  const DEFAULT_MODEL_ID = 'hd26n960';
  const MAX_DETECTIONS = 800; // Easily handles 325-402+ dense rebar bundles

  let activeModelId = null;
  let activeSession = null;
  let loadingPromise = null;
  let sessionMeta = { inputName: 'images', outputName: 'output0', inputSize: 640 };
  let ortConfigured = false;

  function isAvailable() {
    return typeof global.ort !== 'undefined';
  }

  function normalizeModelId(modelId) {
    if (MODELS[modelId]) return modelId;
    if (LEGACY_MAP[modelId]) return LEGACY_MAP[modelId];
    return DEFAULT_MODEL_ID;
  }

  function getModelInfo(modelId) {
    return MODELS[normalizeModelId(modelId)];
  }

  function configureOrt() {
    if (ortConfigured || !isAvailable()) return;
    const ort = global.ort;
    ort.env.wasm.wasmPaths = new URL('./vendor/ort/', global.location.href).href;
    ort.env.wasm.numThreads = 1; // Works without COOP/COEP headers on GitHub Pages & iOS Safari
    ort.env.wasm.simd = true;
    ortConfigured = true;
  }

  async function releaseActiveSession() {
    if (activeSession) {
      try {
        if (typeof activeSession.release === 'function') {
          await activeSession.release();
        }
      } catch (_) {}
      activeSession = null;
      activeModelId = null;
    }
  }

  async function ensureSession(modelId, onProgress) {
    if (!isAvailable()) {
      throw new Error('本地 ONNX 推理引擎未加载，请刷新页面重试');
    }
    const info = getModelInfo(modelId);

    if (activeSession && activeModelId === info.id) {
      return { session: activeSession, info };
    }

    if (loadingPromise) {
      await loadingPromise.catch(() => {});
      if (activeSession && activeModelId === info.id) {
        return { session: activeSession, info };
      }
    }

    loadingPromise = (async () => {
      configureOrt();

      if (activeSession && activeModelId !== info.id) {
        if (onProgress) onProgress(`正在切换至 ${info.shortName}（释放旧模型内存）…`);
        await releaseActiveSession();
      }

      if (onProgress) {
        onProgress(`正在加载 ${info.shortName}（${info.sizeLabel}，首次下载后永久离线缓存）…`);
      }

      const resp = await fetch(info.url);
      if (!resp.ok) {
        throw new Error(`无法加载模型 ${info.shortName} (${resp.status})`);
      }
      const buffer = await resp.arrayBuffer();

      if (onProgress) onProgress(`正在初始化 ${info.shortName} 神经网络…`);
      const session = await global.ort.InferenceSession.create(buffer, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all'
      });

      activeSession = session;
      activeModelId = info.id;
      sessionMeta = {
        inputName: session.inputNames[0] || 'images',
        outputName: session.outputNames[0] || 'output0',
        inputSize: info.inputSize
      };
      return { session, info };
    })();

    try {
      return await loadingPromise;
    } finally {
      loadingPromise = null;
    }
  }

  async function preloadAllModels(selectedModelId, onProgress) {
    const ids = Object.keys(MODELS);
    const primary = getModelInfo(selectedModelId).id;
    await ensureSession(primary, onProgress);

    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (id === primary) continue;
      const info = MODELS[id];
      if (onProgress) {
        onProgress(`正在离线缓存 ${info.shortName}（${info.sizeLabel}，${i + 1}/${ids.length}）…`);
      }
      const resp = await fetch(info.url);
      if (!resp.ok) throw new Error(`下载 ${info.shortName} 失败 (${resp.status})`);
      await resp.arrayBuffer();
    }
    return ids.length;
  }

  function letterboxToTensor(image, cropBox, size) {
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d', { willReadFrequently: true });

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
    const dims = outputTensor.dims;
    const boxes = [];

    if (dims.length === 3 && dims[1] <= 12 && dims[2] > dims[1]) {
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

  function nmsBoxes(boxes, iouThresh = 0.45, maxDet = MAX_DETECTIONS, useSanityFilter = true) {
    const sorted = boxes.slice().sort((a, b) => b.conf - a.conf);
    let kept = [];
    for (const box of sorted) {
      // Reject non-end-face elongated streaks (side shafts, straps, tags)
      if (useSanityFilter && Math.max(box.w / box.h, box.h / box.w) > 2.8) {
        continue;
      }
      let dup = false;
      for (const k of kept) {
        if (iou(box, k) > iouThresh) {
          dup = true;
          break;
        }
        const minSide = Math.min(box.w, box.h, k.w, k.h);
        const dist = Math.hypot(box.cx - k.cx, box.cy - k.cy);
        if (dist < minSide * 0.45) {
          dup = true;
          break;
        }
      }
      if (!dup) {
        kept.push(box);
        if (kept.length >= maxDet) break;
      }
    }

    // Reject extreme background size outliers when counting a bundle (>= 12 bars)
    if (useSanityFilter && kept.length >= 12) {
      const areas = kept.map(b => b.w * b.h).sort((a, b) => a - b);
      const med = areas[Math.floor(areas.length / 2)];
      kept = kept.filter(b => {
        const a = b.w * b.h;
        return a >= med * 0.12 && a <= med * 6.5;
      });
    }

    return kept;
  }

  function buildOverlappingTiles(roi, gridN = 2, overlap = 0.2) {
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
    return nmsBoxes(boxes, 0.45, MAX_DETECTIONS, true);
  }

  async function detectRebarYOLO(image, options) {
    const t0 = performance.now();
    const opts = options || {};
    const sensitivity = Math.max(15, Math.min(95, Number(opts.sensitivity ?? 58)));
    const denseMode = !!opts.denseMode;
    const modelId = normalizeModelId(opts.modelId);
    const onProgress = opts.onProgress;

    // Empirically calibrated for YOLO26 V2 multi-spec industrial models:
    // Default sensitivity 58 => conf 0.25 (lowest MAE across Φ10–Φ28mm!)
    const confThresh = Math.max(0.10, Math.min(0.58, 0.52 - ((sensitivity - 15) / 80) * 0.50));
    const { session, info } = await ensureSession(modelId, onProgress);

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
      if (onProgress) onProgress(`${info.shortName} 本地识别中…`);
      await new Promise(r => setTimeout(r, 10));
      allBoxes = await runSingleCrop(session, image, roi, confThresh);
    } else {
      const tiles = buildOverlappingTiles(roi, 2, 0.2);
      for (let i = 0; i < tiles.length; i++) {
        if (onProgress) onProgress(`${info.shortName} 超密分块识别 ${i + 1}/${tiles.length}…`);
        await new Promise(r => setTimeout(r, 10));
        const tile = tiles[i];
        const tileBoxes = await runSingleCrop(session, image, tile, confThresh);
        const marginX = tile.w * 0.012;
        const marginY = tile.h * 0.012;
        for (const b of tileBoxes) {
          const onInternalLeft = tile.gx > 0 && b.x1 < tile.x + marginX;
          const onInternalRight = tile.gx < tile.gridN - 1 && b.x2 > tile.x + tile.w - marginX;
          const onInternalTop = tile.gy > 0 && b.y1 < tile.y + marginY;
          const onInternalBottom = tile.gy < tile.gridN - 1 && b.y2 > tile.y + tile.h - marginY;
          if (onInternalLeft || onInternalRight || onInternalTop || onInternalBottom) {
            b.conf *= 0.72;
          }
          allBoxes.push(b);
        }
      }
      allBoxes = nmsBoxes(allBoxes, 0.42, MAX_DETECTIONS, true);
    }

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
      modelInfo: info,
      confThresh: Number(confThresh.toFixed(2)),
      elapsedMs: Math.round(performance.now() - t0)
    };
  }

  Dianshu.YoloEngine = {
    MODELS,
    DEFAULT_MODEL_ID,
    isAvailable,
    normalizeModelId,
    getModelInfo,
    ensureSession,
    releaseActiveSession,
    preloadAllModels,
    detectRebarYOLO
  };
})(window);
