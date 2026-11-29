(function (global) {
  'use strict';

  const Dianshu = global.Dianshu = global.Dianshu || {};

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  class CanvasEditor {
    constructor(canvas, viewport, callbacks) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.viewport = viewport;
      this.cb = callbacks || {};

      this.image = null;
      this.imgW = 0;
      this.imgH = 0;

      // View transform: screenX = offsetX + imgX * scale
      this.scale = 1;
      this.minScale = 0.2;
      this.maxScale = 12;
      this.fitScale = 1;
      this.offsetX = 0;
      this.offsetY = 0;

      // Points: [{ x, y }] in original image pixel coords
      this.points = [];
      this.undoStack = [];
      this.redoStack = [];

      // ROI: { x, y, w, h } in original image pixel coords, or null
      this.roi = null;
      this.draftRoi = null;

      // Modes & Style
      this.tool = 'smart'; // 'smart' | 'add' | 'remove' | 'roi'
      this.markerColor = '#ff5e2b';
      this.showNumbers = true;
      this.markerSize = 12; // screen-space base radius in px (scaled softly)

      // Interaction state
      this.pointers = new Map();
      this.gesture = null;

      this._bindEvents();
      this._resize();
    }

    _bindEvents() {
      const c = this.canvas;
      c.addEventListener('pointerdown', e => this._onPointerDown(e));
      c.addEventListener('pointermove', e => this._onPointerMove(e));
      c.addEventListener('pointerup', e => this._onPointerUp(e));
      c.addEventListener('pointercancel', e => this._onPointerUp(e));
      c.addEventListener('wheel', e => this._onWheel(e), { passive: false });

      if (typeof ResizeObserver !== 'undefined') {
        this._ro = new ResizeObserver(() => this._resize());
        this._ro.observe(this.viewport);
      } else {
        window.addEventListener('resize', () => this._resize());
      }
    }

    _resize() {
      const rect = this.viewport.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      this.viewW = Math.max(1, Math.round(rect.width));
      this.viewH = Math.max(1, Math.round(rect.height));
      this.dpr = dpr;
      this.canvas.width = Math.round(this.viewW * dpr);
      this.canvas.height = Math.round(this.viewH * dpr);
      if (this.image) {
        this._updateScaleBounds();
        this._clampOffset();
      }
      this.render();
    }

    setImage(img, initialPoints, initialRoi) {
      this.image = img;
      this.imgW = img.naturalWidth || img.width;
      this.imgH = img.naturalHeight || img.height;
      this.points = Array.isArray(initialPoints) ? initialPoints.map(p => ({ x: p.x, y: p.y })) : [];
      this.roi = initialRoi ? { ...initialRoi } : null;
      this.draftRoi = null;
      this.undoStack = [];
      this.redoStack = [];
      this._updateScaleBounds();
      this.resetView();
      this._emitChange();
      this._emitRoiChange();
    }

    _updateScaleBounds() {
      if (!this.image) return;
      const sx = (this.viewW - 20) / this.imgW;
      const sy = (this.viewH - 20) / this.imgH;
      this.fitScale = Math.min(sx, sy);
      this.minScale = this.fitScale * 0.65;
      this.maxScale = Math.max(this.fitScale * 9, 4);
    }

    resetView() {
      if (!this.image) return;
      this._updateScaleBounds();
      this.scale = this.fitScale;
      this.offsetX = (this.viewW - this.imgW * this.scale) / 2;
      this.offsetY = (this.viewH - this.imgH * this.scale) / 2;
      this.render();
      this._emitZoom();
    }

    zoomBy(factor, cx, cy) {
      if (!this.image) return;
      const centerX = cx !== undefined ? cx : this.viewW / 2;
      const centerY = cy !== undefined ? cy : this.viewH / 2;
      const imgX = (centerX - this.offsetX) / this.scale;
      const imgY = (centerY - this.offsetY) / this.scale;
      const nextScale = clamp(this.scale * factor, this.minScale, this.maxScale);
      this.scale = nextScale;
      this.offsetX = centerX - imgX * this.scale;
      this.offsetY = centerY - imgY * this.scale;
      this._clampOffset();
      this.render();
      this._emitZoom();
    }

    _clampOffset() {
      if (!this.image) return;
      const drawW = this.imgW * this.scale;
      const drawH = this.imgH * this.scale;
      if (drawW <= this.viewW) {
        this.offsetX = (this.viewW - drawW) / 2;
      } else {
        this.offsetX = clamp(this.offsetX, this.viewW - drawW - 40, 40);
      }
      if (drawH <= this.viewH) {
        this.offsetY = (this.viewH - drawH) / 2;
      } else {
        this.offsetY = clamp(this.offsetY, this.viewH - drawH - 40, 40);
      }
    }

    screenToImage(sx, sy) {
      return {
        x: (sx - this.offsetX) / this.scale,
        y: (sy - this.offsetY) / this.scale
      };
    }

    imageToScreen(ix, iy) {
      return {
        x: this.offsetX + ix * this.scale,
        y: this.offsetY + iy * this.scale
      };
    }

    setTool(tool) {
      this.tool = tool;
      this.canvas.style.cursor = tool === 'roi' ? 'crosshair' : 'pointer';
    }

    setStyle(opts) {
      if (opts.color !== undefined) this.markerColor = opts.color;
      if (opts.showNumbers !== undefined) this.showNumbers = !!opts.showNumbers;
      if (opts.markerSize !== undefined) this.markerSize = Number(opts.markerSize);
      this.render();
    }

    clearRoi() {
      this.roi = null;
      this.draftRoi = null;
      this.render();
      this._emitRoiChange();
    }

    _pushUndo() {
      this.undoStack.push(this.points.map(p => ({ x: p.x, y: p.y })));
      if (this.undoStack.length > 40) this.undoStack.shift();
      this.redoStack = [];
    }

    setPoints(newPoints, recordUndo = true) {
      if (recordUndo) this._pushUndo();
      this.points = newPoints.map(p => ({ x: p.x, y: p.y }));
      this.render();
      this._emitChange();
    }

    clearPoints() {
      if (!this.points.length) return;
      this._pushUndo();
      this.points = [];
      this.render();
      this._emitChange();
    }

    undo() {
      if (!this.undoStack.length) return;
      this.redoStack.push(this.points.map(p => ({ x: p.x, y: p.y })));
      this.points = this.undoStack.pop();
      this.render();
      this._emitChange();
    }

    redo() {
      if (!this.redoStack.length) return;
      this.undoStack.push(this.points.map(p => ({ x: p.x, y: p.y })));
      this.points = this.redoStack.pop();
      this.render();
      this._emitChange();
    }

    canUndo() { return this.undoStack.length > 0; }
    canRedo() { return this.redoStack.length > 0; }

    _findHitPoint(screenX, screenY) {
      const hitRadius = Math.max(16, this.markerSize + 6);
      const hitR2 = hitRadius * hitRadius;
      let bestIdx = -1;
      let bestDist2 = hitR2;
      for (let i = this.points.length - 1; i >= 0; i--) {
        const sp = this.imageToScreen(this.points[i].x, this.points[i].y);
        const dx = sp.x - screenX;
        const dy = sp.y - screenY;
        const d2 = dx * dx + dy * dy;
        if (d2 <= bestDist2) {
          bestDist2 = d2;
          bestIdx = i;
        }
      }
      return bestIdx;
    }

    _handleTap(screenX, screenY) {
      if (!this.image || this.tool === 'roi') return;
      const imgPt = this.screenToImage(screenX, screenY);
      const insideImage = imgPt.x >= 0 && imgPt.x <= this.imgW && imgPt.y >= 0 && imgPt.y <= this.imgH;
      const hitIdx = this._findHitPoint(screenX, screenY);

      if (this.tool === 'remove') {
        if (hitIdx !== -1) {
          this._pushUndo();
          this.points.splice(hitIdx, 1);
          this._haptic(8);
          this.render();
          this._emitChange();
        }
        return;
      }

      if (this.tool === 'smart' && hitIdx !== -1) {
        this._pushUndo();
        this.points.splice(hitIdx, 1);
        this._haptic(8);
        this.render();
        this._emitChange();
        return;
      }

      if ((this.tool === 'smart' || this.tool === 'add') && insideImage) {
        this._pushUndo();
        this.points.push({ x: imgPt.x, y: imgPt.y });
        this._haptic(10);
        this.render();
        this._emitChange();
      }
    }

    _haptic(ms) {
      if (navigator.vibrate) {
        try { navigator.vibrate(ms); } catch (_) {}
      }
    }

    _localPos(e) {
      const rect = this.canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    _onPointerDown(e) {
      if (!this.image) return;
      this.canvas.setPointerCapture(e.pointerId);
      const pos = this._localPos(e);
      this.pointers.set(e.pointerId, pos);

      if (this.pointers.size === 1) {
        if (this.tool === 'roi') {
          const imgPt = this.screenToImage(pos.x, pos.y);
          this.gesture = {
            type: 'roi',
            startImg: {
              x: clamp(imgPt.x, 0, this.imgW),
              y: clamp(imgPt.y, 0, this.imgH)
            }
          };
          this.draftRoi = { x: this.gesture.startImg.x, y: this.gesture.startImg.y, w: 0, h: 0 };
        } else {
          this.gesture = {
            type: 'pan-or-tap',
            startX: pos.x,
            startY: pos.y,
            startOffsetX: this.offsetX,
            startOffsetY: this.offsetY,
            moved: false
          };
        }
      } else if (this.pointers.size === 2) {
        this.draftRoi = null;
        const pts = Array.from(this.pointers.values());
        const midX = (pts[0].x + pts[1].x) / 2;
        const midY = (pts[0].y + pts[1].y) / 2;
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        this.gesture = {
          type: 'pinch',
          startDist: Math.max(1, dist),
          startScale: this.scale,
          anchorImgX: (midX - this.offsetX) / this.scale,
          anchorImgY: (midY - this.offsetY) / this.scale
        };
      }
    }

    _onPointerMove(e) {
      if (!this.image || !this.pointers.has(e.pointerId)) return;
      const pos = this._localPos(e);
      this.pointers.set(e.pointerId, pos);

      if (!this.gesture) return;

      if (this.gesture.type === 'pinch' && this.pointers.size >= 2) {
        const pts = Array.from(this.pointers.values());
        const midX = (pts[0].x + pts[1].x) / 2;
        const midY = (pts[0].y + pts[1].y) / 2;
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        const nextScale = clamp(this.gesture.startScale * (dist / this.gesture.startDist), this.minScale, this.maxScale);
        this.scale = nextScale;
        this.offsetX = midX - this.gesture.anchorImgX * this.scale;
        this.offsetY = midY - this.gesture.anchorImgY * this.scale;
        this._clampOffset();
        this.render();
        this._emitZoom();
      } else if (this.gesture.type === 'roi' && this.pointers.size === 1) {
        const curImg = this.screenToImage(pos.x, pos.y);
        const cx = clamp(curImg.x, 0, this.imgW);
        const cy = clamp(curImg.y, 0, this.imgH);
        const x = Math.min(this.gesture.startImg.x, cx);
        const y = Math.min(this.gesture.startImg.y, cy);
        const w = Math.abs(cx - this.gesture.startImg.x);
        const h = Math.abs(cy - this.gesture.startImg.y);
        this.draftRoi = { x, y, w, h };
        this.render();
      } else if (this.gesture.type === 'pan-or-tap' && this.pointers.size === 1) {
        const dx = pos.x - this.gesture.startX;
        const dy = pos.y - this.gesture.startY;
        if (!this.gesture.moved && Math.hypot(dx, dy) > 7) {
          this.gesture.moved = true;
        }
        if (this.gesture.moved) {
          this.offsetX = this.gesture.startOffsetX + dx;
          this.offsetY = this.gesture.startOffsetY + dy;
          this._clampOffset();
          this.render();
        }
      }
    }

    _onPointerUp(e) {
      if (!this.pointers.has(e.pointerId)) return;
      const pos = this._localPos(e);
      this.pointers.delete(e.pointerId);

      if (this.gesture) {
        if (this.gesture.type === 'pan-or-tap' && !this.gesture.moved) {
          this._handleTap(pos.x, pos.y);
        } else if (this.gesture.type === 'roi' && this.draftRoi) {
          if (this.draftRoi.w >= 24 && this.draftRoi.h >= 24) {
            this.roi = { ...this.draftRoi };
            this._emitRoiChange();
          }
          this.draftRoi = null;
          this.render();
        }
      }

      if (this.pointers.size === 0) {
        this.gesture = null;
      } else if (this.pointers.size === 1) {
        // Transition smoothly from pinch back to pan without jumping
        const remaining = Array.from(this.pointers.values())[0];
        this.gesture = {
          type: 'pan-or-tap',
          startX: remaining.x,
          startY: remaining.y,
          startOffsetX: this.offsetX,
          startOffsetY: this.offsetY,
          moved: true
        };
      }
    }

    _onWheel(e) {
      if (!this.image) return;
      e.preventDefault();
      const pos = this._localPos(e);
      const factor = e.deltaY < 0 ? 1.16 : 1 / 1.16;
      this.zoomBy(factor, pos.x, pos.y);
    }

    _emitChange() {
      if (this.cb.onPointsChange) this.cb.onPointsChange(this.points.length);
    }

    _emitRoiChange() {
      if (this.cb.onRoiChange) this.cb.onRoiChange(this.roi);
    }

    _emitZoom() {
      if (this.cb.onZoomChange) {
        const pct = Math.round((this.scale / this.fitScale) * 100);
        this.cb.onZoomChange(pct);
      }
    }

    _textColorForBg(hex) {
      const h = hex.replace('#', '');
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      const lum = (0.299 * r + 0.587 * g + 0.114 * b);
      return lum > 165 ? '#10211c' : '#ffffff';
    }

    render() {
      const ctx = this.ctx;
      ctx.save();
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, this.viewW, this.viewH);

      if (!this.image) {
        ctx.restore();
        return;
      }

      // Draw image
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(
        this.image,
        this.offsetX,
        this.offsetY,
        this.imgW * this.scale,
        this.imgH * this.scale
      );

      // Draw active or draft ROI box
      const activeRoi = this.draftRoi || this.roi;
      if (activeRoi && activeRoi.w > 2 && activeRoi.h > 2) {
        const tl = this.imageToScreen(activeRoi.x, activeRoi.y);
        const rw = activeRoi.w * this.scale;
        const rh = activeRoi.h * this.scale;
        const imgTL = this.imageToScreen(0, 0);
        const imgDrawW = this.imgW * this.scale;
        const imgDrawH = this.imgH * this.scale;

        // Dim area outside ROI within image bounds
        ctx.save();
        ctx.fillStyle = 'rgba(10, 24, 20, 0.44)';
        ctx.beginPath();
        ctx.rect(imgTL.x, imgTL.y, imgDrawW, imgDrawH);
        ctx.rect(tl.x, tl.y, rw, rh);
        ctx.fill('evenodd');

        ctx.strokeStyle = '#8bf0b8';
        ctx.lineWidth = 2;
        ctx.setLineDash([7, 5]);
        ctx.strokeRect(tl.x, tl.y, rw, rh);
        ctx.restore();
      }

      // Draw markers
      const r = this.markerSize;
      const textColor = this._textColorForBg(this.markerColor);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      for (let i = 0; i < this.points.length; i++) {
        const sp = this.imageToScreen(this.points[i].x, this.points[i].y);
        if (sp.x < -r * 2 || sp.x > this.viewW + r * 2 || sp.y < -r * 2 || sp.y > this.viewH + r * 2) {
          continue;
        }

        ctx.beginPath();
        ctx.arc(sp.x, sp.y, r, 0, Math.PI * 2);
        ctx.fillStyle = this.markerColor;
        ctx.fill();
        ctx.lineWidth = Math.max(1.5, r * 0.16);
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();

        if (this.showNumbers && r >= 8) {
          const numStr = String(i + 1);
          const fontSize = numStr.length >= 3 ? Math.round(r * 0.82) : Math.round(r * 1.02);
          ctx.font = `700 ${Math.max(8, fontSize)}px -apple-system, BlinkMacSystemFont, sans-serif`;
          ctx.fillStyle = textColor;
          ctx.fillText(numStr, sp.x, sp.y + 0.5);
        }
      }

      ctx.restore();
    }

    /**
     * Render full-resolution annotated image with industrial count watermark bar.
     */
    async exportAnnotatedBlob(meta) {
      if (!this.image) return null;
      const maxExportSide = 2200;
      const ratio = Math.min(1, maxExportSide / Math.max(this.imgW, this.imgH));
      const w = Math.round(this.imgW * ratio);
      const h = Math.round(this.imgH * ratio);
      const barH = Math.max(66, Math.round(w * 0.068));

      const out = document.createElement('canvas');
      out.width = w;
      out.height = h + barH;
      const ctx = out.getContext('2d');

      ctx.drawImage(this.image, 0, 0, w, h);

      // Draw ROI outline gently if present
      if (this.roi) {
        ctx.save();
        ctx.strokeStyle = 'rgba(139, 240, 184, 0.85)';
        ctx.lineWidth = Math.max(2, Math.round(w * 0.0025));
        ctx.setLineDash([10, 7]);
        ctx.strokeRect(
          this.roi.x * ratio,
          this.roi.y * ratio,
          this.roi.w * ratio,
          this.roi.h * ratio
        );
        ctx.restore();
      }

      // Compute balanced marker radius on exported image
      const scaleFromView = (w / this.imgW) / Math.max(0.05, this.fitScale);
      const exportR = clamp(Math.round(this.markerSize * scaleFromView * 0.92), 10, Math.round(w * 0.026));
      const textColor = this._textColorForBg(this.markerColor);

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      for (let i = 0; i < this.points.length; i++) {
        const px = this.points[i].x * ratio;
        const py = this.points[i].y * ratio;
        ctx.beginPath();
        ctx.arc(px, py, exportR, 0, Math.PI * 2);
        ctx.fillStyle = this.markerColor;
        ctx.fill();
        ctx.lineWidth = Math.max(2, exportR * 0.16);
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();

        if (this.showNumbers) {
          const numStr = String(i + 1);
          const fontSize = numStr.length >= 3 ? Math.round(exportR * 0.8) : Math.round(exportR * 0.98);
          ctx.font = `700 ${Math.max(10, fontSize)}px -apple-system, BlinkMacSystemFont, "Microsoft YaHei", sans-serif`;
          ctx.fillStyle = textColor;
          ctx.fillText(numStr, px, py + 1);
        }
      }

      // Bottom industrial watermark bar
      ctx.fillStyle = '#142924';
      ctx.fillRect(0, h, w, barH);

      const padX = Math.round(w * 0.028);
      const countText = `共 ${this.points.length} 支`;
      const bigFont = Math.round(barH * 0.48);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.font = `800 ${bigFont}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;
      ctx.fillStyle = '#8bf0b8';
      ctx.fillText(countText, padX, h + barH * 0.52);

      const infoParts = [];
      if (meta && meta.spec) infoParts.push(meta.spec);
      if (meta && meta.batch) infoParts.push(meta.batch);
      if (meta && meta.note) infoParts.push(meta.note);
      const infoLine = infoParts.join(' · ') || '钢材点数相机';
      const timeLine = (meta && meta.timeText) || new Date().toLocaleString('zh-CN', { hour12: false });

      ctx.textAlign = 'right';
      const subFont = Math.max(13, Math.round(barH * 0.27));
      ctx.font = `650 ${subFont}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;
      ctx.fillStyle = '#ffffff';
      ctx.fillText(infoLine, w - padX, h + barH * 0.34);

      ctx.font = `400 ${Math.max(11, Math.round(barH * 0.22))}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
      ctx.fillStyle = '#b7d6c6';
      ctx.fillText(timeLine, w - padX, h + barH * 0.72);

      return new Promise(resolve => {
        out.toBlob(blob => resolve(blob), 'image/jpeg', 0.92);
      });
    }

    /**
     * Create a compact base64 JPEG thumbnail with markers for history cards.
     */
    createThumbnailDataUrl(maxW = 480) {
      if (!this.image) return '';
      const ratio = Math.min(1, maxW / this.imgW);
      const w = Math.max(1, Math.round(this.imgW * ratio));
      const h = Math.max(1, Math.round(this.imgH * ratio));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      ctx.drawImage(this.image, 0, 0, w, h);

      const r = clamp(Math.round(w * 0.011), 3, 7);
      for (let i = 0; i < this.points.length; i++) {
        ctx.beginPath();
        ctx.arc(this.points[i].x * ratio, this.points[i].y * ratio, r, 0, Math.PI * 2);
        ctx.fillStyle = this.markerColor;
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
      }
      return c.toDataURL('image/jpeg', 0.78);
    }

    /**
     * Create compressed original image dataURL for IndexedDB storage (reopenable!).
     */
    createStoredImageDataUrl(maxSide = 1400) {
      if (!this.image) return '';
      const ratio = Math.min(1, maxSide / Math.max(this.imgW, this.imgH));
      const w = Math.max(1, Math.round(this.imgW * ratio));
      const h = Math.max(1, Math.round(this.imgH * ratio));
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      ctx.drawImage(this.image, 0, 0, w, h);
      return {
        dataUrl: c.toDataURL('image/jpeg', 0.84),
        scale: ratio
      };
    }
  }

  Dianshu.CanvasEditor = CanvasEditor;
})(window);
