(function (global) {
  'use strict';

  const Dianshu = global.Dianshu;

  function $(id) { return document.getElementById(id); }

  const STEEL_NAMES = {
    rebar: '螺纹钢 / 圆钢',
    pipe: '钢管 / 空心管',
    square: '方钢 / 混合'
  };

  let settings = Dianshu.Storage.loadSettings();
  let editor = null;
  let currentRecordId = null;
  let lastEngineLabel = '等待导入图片';
  let demoToggle = 0;
  let historyCache = [];
  let deferredInstallPrompt = null;

  // Live camera state
  let cameraStream = null;
  let cameraFacing = 'environment';
  let torchEnabled = false;

  let toastTimer = null;
  function showToast(msg, ms = 2400) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms);
  }

  function formatTime(ts) {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatDateKey(ts) {
    const d = new Date(ts);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function setLoading(show, text) {
    $('stage-loading').hidden = !show;
    if (text) $('loading-text').textContent = text;
  }

  function updateNetworkPill() {
    const pill = $('network-pill');
    const txt = $('network-text');
    if (navigator.onLine) {
      pill.classList.remove('is-offline');
      txt.textContent = settings.apiKey ? '在线 · AI 已配置' : '在线 · 离线就绪';
    } else {
      pill.classList.add('is-offline');
      txt.textContent = '离线模式可用';
    }
  }

  function switchTab(pageName) {
    const pages = ['count', 'history', 'settings'];
    for (const p of pages) {
      const sec = $(`page-${p}`);
      if (sec) sec.hidden = p !== pageName;
    }
    document.querySelectorAll('.nav button[data-page]').forEach(btn => {
      if (btn.dataset.page === pageName) {
        btn.setAttribute('aria-current', 'page');
      } else {
        btn.removeAttribute('aria-current');
      }
    });
    if (pageName === 'count' && editor) {
      requestAnimationFrame(() => editor._resize());
    }
    if (pageName === 'history') {
      refreshHistory();
    }
  }

  function updateWorkspaceButtons() {
    const hasImg = !!(editor && editor.image);
    const count = editor ? editor.points.length : 0;

    $('stage-empty').hidden = hasImg;
    $('hud-count').hidden = !hasImg;
    $('hud-zoom').hidden = !hasImg;
    $('hud-hint').hidden = !hasImg;

    $('hud-count-num').textContent = String(count);
    $('total-count').textContent = String(count);
    $('engine-badge').textContent = hasImg ? lastEngineLabel : '等待导入图片';

    $('btn-detect-offline').disabled = !hasImg;
    $('btn-detect-ai').disabled = !hasImg;
    $('btn-save-record').disabled = !hasImg;
    $('btn-export-image').disabled = !hasImg;
    $('btn-undo').disabled = !(editor && editor.canUndo());
    $('btn-redo').disabled = !(editor && editor.canRedo());
    $('btn-clear-points').disabled = count === 0;
  }

  function updateRoiUI(roi) {
    const hasRoi = !!(roi && roi.w >= 20 && roi.h >= 20);
    $('btn-clear-roi').hidden = !hasRoi;
    $('roi-badge').textContent = hasRoi
      ? `识别范围：框选区 (${Math.round(roi.w)}×${Math.round(roi.h)})`
      : '识别范围：全图';
  }

  function loadImageFromSource(src, options) {
    const opts = options || {};
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        currentRecordId = opts.recordId || null;
        lastEngineLabel = opts.engineLabel || '图片已加载，可自动识别或手动点选';
        editor.setImage(img, opts.points || [], opts.roi || null);
        if (opts.spec !== undefined) $('input-spec').value = opts.spec;
        if (opts.batch !== undefined) $('input-batch').value = opts.batch;
        if (opts.note !== undefined) $('input-note').value = opts.note;
        updateWorkspaceButtons();
        resolve(img);
      };
      img.onerror = () => reject(new Error('图片读取失败，请重新选择照片'));
      img.src = src;
    });
  }

  function handleFileSelected(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        await loadImageFromSource(reader.result, {
          engineLabel: '照片已载入 · 点击识别或手动标点'
        });
        showToast('照片已载入，可点击「离线本地识别」或「AI 高精度点数」');
      } catch (err) {
        showToast(err.message);
      }
    };
    reader.readAsDataURL(file);
  }

  // ---- Detection Runners ----
  async function runOfflineDetection() {
    if (!editor || !editor.image) return;

    // For rebar / round steel, use the selected local offline YOLO neural network model!
    if (settings.steelType === 'rebar' && Dianshu.YoloEngine && Dianshu.YoloEngine.isAvailable()) {
      const mInfo = Dianshu.YoloEngine.getModelInfo(settings.yoloModel);
      setLoading(true, `正在启动 ${mInfo.shortName} 离线识别…`);
      try {
        const res = await Dianshu.YoloEngine.detectRebarYOLO(editor.image, {
          modelId: settings.yoloModel,
          sensitivity: settings.sensitivity,
          roi: editor.roi,
          denseMode: !!settings.denseMode,
          onProgress: msg => setLoading(true, msg)
        });
        editor.setPoints(res.points, true);
        const modeTag = settings.denseMode ? '超密分块' : '标准';
        lastEngineLabel = `${res.modelInfo.shortName} 离线 · ${modeTag} (${(res.elapsedMs / 1000).toFixed(1)}s)`;
        updateWorkspaceButtons();
        if (res.points.length === 0) {
          showToast('未检测到螺纹钢端面，可尝试调高灵敏度或切换模型');
        } else {
          showToast(`${res.modelInfo.shortName} 识别完成：共 ${res.points.length} 支`);
        }
        return;
      } catch (yoloErr) {
        console.warn('YOLO offline failed, falling back to geometric CV:', yoloErr);
        showToast(`YOLO 模型未就绪，已自动改用快速几何识别（${yoloErr.message}）`, 3200);
      } finally {
        setLoading(false);
      }
    }

    // Geometric offline CV (for hollow pipes, square steel, or fallback)
    setLoading(true, '正在进行离线端面识别…');
    setTimeout(() => {
      try {
        const res = Dianshu.Detector.detectOffline(editor.image, {
          steelType: settings.steelType,
          sensitivity: settings.sensitivity,
          sizeHint: settings.sizeHint,
          roi: editor.roi
        });
        editor.setPoints(res.points, true);
        lastEngineLabel = `几何离线识别 · ${STEEL_NAMES[settings.steelType]} (${res.elapsedMs}ms)`;
        updateWorkspaceButtons();
        if (res.points.length === 0) {
          showToast('未检测到明显端面，请调高灵敏度或切换钢材类型');
        } else {
          showToast(`离线识别完成：共 ${res.points.length} 支（可点击微调补删）`);
        }
      } catch (err) {
        showToast(`离线识别出错：${err.message}`);
      } finally {
        setLoading(false);
      }
    }, 30);
  }

  async function runAIDetection() {
    if (!editor || !editor.image) return;
    if (!settings.apiKey || !settings.apiKey.trim()) {
      showToast('请先在「识别设置」填入视觉模型 API Key', 3000);
      switchTab('settings');
      $('ai-api-key').focus();
      return;
    }
    setLoading(true, `正在调用 AI 模型 (${settings.model}) 精准点数…`);
    try {
      const res = await Dianshu.AIVision.detectWithAI(editor.image, {
        steelType: settings.steelType,
        roi: editor.roi,
        config: settings
      });
      editor.setPoints(res.points, true);
      lastEngineLabel = `AI 识别 · ${settings.model}`;
      updateWorkspaceButtons();
      showToast(`AI 点数完成：共 ${res.points.length} 支（可放大核对微调）`);
    } catch (err) {
      showToast(err.message || 'AI 识别失败，可先使用离线识别', 3800);
    } finally {
      setLoading(false);
    }
  }

  // ---- Save & Export ----
  async function saveCurrentRecord() {
    if (!editor || !editor.image) return;
    const stored = editor.createStoredImageDataUrl(1400);
    const scaledPoints = editor.points.map(p => ({
      x: Number((p.x * stored.scale).toFixed(1)),
      y: Number((p.y * stored.scale).toFixed(1))
    }));
    const scaledRoi = editor.roi
      ? {
        x: editor.roi.x * stored.scale,
        y: editor.roi.y * stored.scale,
        w: editor.roi.w * stored.scale,
        h: editor.roi.h * stored.scale
      }
      : null;

    const now = Date.now();
    const id = currentRecordId || `rec_${now}_${Math.random().toString(36).slice(2, 7)}`;
    const record = {
      id,
      createdAt: now,
      count: editor.points.length,
      steelType: settings.steelType,
      engine: lastEngineLabel,
      spec: $('input-spec').value.trim(),
      batch: $('input-batch').value.trim(),
      note: $('input-note').value.trim(),
      points: scaledPoints,
      roi: scaledRoi,
      thumbnail: editor.createThumbnailDataUrl(480),
      imageDataUrl: stored.dataUrl
    };

    try {
      await Dianshu.Storage.saveRecord(record);
      currentRecordId = id;
      await refreshHistoryBadge();
      showToast(`已保存点数记录（共 ${record.count} 支）`);
    } catch (err) {
      showToast('保存记录失败：存储空间可能已满');
    }
  }

  async function exportAnnotatedImage() {
    if (!editor || !editor.image) return;
    setLoading(true, '正在生成带序号标注图…');
    try {
      const spec = $('input-spec').value.trim();
      const batch = $('input-batch').value.trim();
      const note = $('input-note').value.trim();
      const blob = await editor.exportAnnotatedBlob({
        spec,
        batch,
        note,
        timeText: formatTime(Date.now())
      });
      if (!blob) return;

      const safeTag = [spec, batch].filter(Boolean).join('_').replace(/[\\/:*?"<>|\s]+/g, '-') || '钢材';
      const fileName = `点数_${safeTag}_${editor.points.length}支_${formatDateKey(Date.now())}.jpg`;

      // Prefer native mobile share sheet on touch devices when file sharing is supported
      const file = new File([blob], fileName, { type: 'image/jpeg' });
      const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
      if (isMobile && navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({
            files: [file],
            title: `钢材点数：共 ${editor.points.length} 支`,
            text: `${spec || STEEL_NAMES[settings.steelType]} ${batch} 共 ${editor.points.length} 支`.trim()
          });
          showToast('已打开分享/保存面板');
          return;
        } catch (shareErr) {
          if (shareErr && shareErr.name === 'AbortError') return;
        }
      }

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      showToast(`已导出标注图：${fileName}`);
    } finally {
      setLoading(false);
    }
  }

  // ---- History Tab ----
  async function refreshHistoryBadge() {
    const list = await Dianshu.Storage.listRecords();
    historyCache = list;
    $('history-badge').textContent = String(list.length);
    return list;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function refreshHistory() {
    const list = await refreshHistoryBadge();
    const q = ($('history-search').value || '').trim().toLowerCase();
    const filtered = q
      ? list.filter(r => {
        const hay = [r.spec, r.batch, r.note, STEEL_NAMES[r.steelType], formatTime(r.createdAt), String(r.count)]
          .join(' ').toLowerCase();
        return hay.includes(q);
      })
      : list;

    const container = $('history-list');
    container.innerHTML = '';
    $('history-empty').hidden = filtered.length > 0;

    for (const item of filtered) {
      const titleParts = [item.spec, item.batch].filter(Boolean);
      const title = titleParts.length ? titleParts.join(' · ') : (STEEL_NAMES[item.steelType] || '钢材点数');

      const card = document.createElement('article');
      card.className = 'history-item';
      card.innerHTML = `
        <div class="history-thumb-wrap">
          <img src="${item.thumbnail || item.imageDataUrl}" alt="${escapeHtml(title)} 标注缩略图" loading="lazy">
          <span class="history-count-tag">${item.count} 支</span>
        </div>
        <div class="history-body">
          <div class="history-title">${escapeHtml(title)}</div>
          <div class="history-meta">
            <span>🕒 ${escapeHtml(formatTime(item.createdAt))}</span>
            <span>${escapeHtml(STEEL_NAMES[item.steelType] || '钢材')}</span>
          </div>
          ${item.note ? `<div class="history-note">${escapeHtml(item.note)}</div>` : ''}
        </div>
        <div class="history-actions">
          <button type="button" class="btn btn-primary btn-sm" data-open-id="${item.id}">继续核对 / 导出</button>
          <button type="button" class="btn btn-danger btn-sm" data-del-id="${item.id}" style="flex:0 0 auto;">删除</button>
        </div>
      `;
      container.appendChild(card);
    }
  }

  async function copyTodaySummary() {
    const list = await refreshHistoryBadge();
    const today = formatDateKey(Date.now());
    const todayList = list.filter(r => formatDateKey(r.createdAt) === today);
    const target = todayList.length ? todayList : list.slice(0, 20);
    if (!target.length) {
      showToast('暂无可汇总的点数记录');
      return;
    }
    const totalBars = target.reduce((s, r) => s + (r.count || 0), 0);
    const header = todayList.length
      ? `【今日钢材点数汇总 ${today}】共 ${todayList.length} 批，合计 ${totalBars} 支`
      : `【最近钢材点数汇总】共 ${target.length} 批，合计 ${totalBars} 支`;
    const lines = [header];
    target.forEach((r, idx) => {
      const label = [r.spec, r.batch].filter(Boolean).join(' ') || STEEL_NAMES[r.steelType];
      const note = r.note ? `（${r.note}）` : '';
      lines.push(`${idx + 1}. ${label}：${r.count} 支 ${note} [${formatTime(r.createdAt).slice(11)}]`);
    });
    const text = lines.join('\n');
    try {
      await navigator.clipboard.writeText(text);
      showToast('汇总已复制到剪贴板，可直接粘贴发微信');
    } catch (_) {
      window.prompt('复制以下点数汇总：', text);
    }
  }

  // ---- Live Camera Modal ----
  async function openLiveCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('当前浏览器不支持网页实时取景，已为你打开系统相机');
      $('input-camera').click();
      return;
    }
    $('camera-modal').hidden = false;
    await startCameraStream();
  }

  async function startCameraStream() {
    stopCameraStream();
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: cameraFacing },
          width: { ideal: 1920 },
          height: { ideal: 1080 }
        },
        audio: false
      });
      const video = $('camera-video');
      video.srcObject = cameraStream;
      await video.play();

      // Check torch capability
      const track = cameraStream.getVideoTracks()[0];
      const caps = track && track.getCapabilities ? track.getCapabilities() : {};
      $('btn-camera-torch').hidden = !caps.torch;
      torchEnabled = false;
    } catch (err) {
      closeLiveCamera();
      showToast('无法打开网页相机（可能未授权或非 HTTPS），改用系统相机');
      $('input-camera').click();
    }
  }

  function stopCameraStream() {
    if (cameraStream) {
      cameraStream.getTracks().forEach(t => t.stop());
      cameraStream = null;
    }
    $('camera-video').srcObject = null;
  }

  function closeLiveCamera() {
    stopCameraStream();
    $('camera-modal').hidden = true;
  }

  async function captureFromLiveCamera() {
    const video = $('camera-video');
    if (!video.videoWidth || !video.videoHeight) return;
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
    const dataUrl = c.toDataURL('image/jpeg', 0.92);
    closeLiveCamera();
    await loadImageFromSource(dataUrl, {
      engineLabel: '实时拍照已载入'
    });
    runOfflineDetection();
  }

  async function toggleTorch() {
    if (!cameraStream) return;
    const track = cameraStream.getVideoTracks()[0];
    if (!track || !track.applyConstraints) return;
    try {
      torchEnabled = !torchEnabled;
      await track.applyConstraints({ advanced: [{ torch: torchEnabled }] });
      $('btn-camera-torch').textContent = torchEnabled ? '🔦 关灯' : '🔦 补光灯';
    } catch (_) {
      showToast('当前设备不支持网页控制闪光灯');
    }
  }

  // ---- Settings Tab ----
  function syncSettingsUI() {
    $('ai-provider').value = settings.provider || 'gemini';
    $('ai-base-url').value = settings.baseUrl || '';
    $('ai-model').value = settings.model || '';
    $('ai-api-key').value = settings.apiKey || '';

    $('slider-sensitivity').value = String(settings.sensitivity);
    $('out-sensitivity').textContent = String(settings.sensitivity);

    $('slider-size').value = String(settings.sizeHint);
    $('out-size').textContent = settings.sizeHint === 0 ? '自动' : `${settings.sizeHint}`;

    $('slider-marker-size').value = String(settings.markerSize);
    $('out-marker-size').textContent = settings.markerSize <= 9 ? '小' : (settings.markerSize >= 16 ? '大' : '中');
    $('chk-show-numbers').checked = !!settings.showNumbers;
    if ($('chk-dense-mode')) $('chk-dense-mode').checked = !!settings.denseMode;
    if ($('row-size-hint')) $('row-size-hint').hidden = settings.steelType === 'rebar';
    if ($('yolo-model-picker')) $('yolo-model-picker').hidden = settings.steelType !== 'rebar';
    if ($('btn-detect-offline')) {
      const mInfo = Dianshu.YoloEngine ? Dianshu.YoloEngine.getModelInfo(settings.yoloModel) : null;
      $('btn-detect-offline').textContent = (settings.steelType === 'rebar' && mInfo)
        ? `⚡ ${mInfo.label} 识别`
        : '⚡ 离线识别';
    }
    if (Dianshu.YoloEngine) {
      const mInfo = Dianshu.YoloEngine.getModelInfo(settings.yoloModel);
      if ($('yolo-model-desc')) $('yolo-model-desc').textContent = mInfo.desc;
      document.querySelectorAll('.model-pill[data-yolo]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.yolo === mInfo.id);
      });
    }

    document.querySelectorAll('.pill[data-steel]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.steel === settings.steelType);
    });
    document.querySelectorAll('.swatch[data-color]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.color === settings.markerColor);
    });

    updateNetworkPill();
  }

  // ---- PWA Install & Service Worker ----
  function initPWA() {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    const dismissed = localStorage.getItem('dianshu_install_tip_dismissed') === '1';
    const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent);

    if (!isStandalone && !dismissed && isIOS) {
      $('install-tip').hidden = false;
    }

    window.addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      deferredInstallPrompt = e;
      if (!dismissed) {
        $('install-tip-text').innerHTML = '📲 <strong>装成独立离线 App：</strong>安装到桌面后可全屏运行，工地断网随时离线点数。';
        $('btn-install-pwa').hidden = false;
        $('install-tip').hidden = false;
      }
    });

    $('btn-install-pwa').addEventListener('click', async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      $('install-tip').hidden = true;
    });

    $('close-tip').addEventListener('click', () => {
      $('install-tip').hidden = true;
      localStorage.setItem('dianshu_install_tip_dismissed', '1');
    });
  }

  // ---- Bind Events & Boot ----
  function init() {
    editor = new Dianshu.CanvasEditor($('count-canvas'), $('stage-viewport'), {
      onPointsChange: () => updateWorkspaceButtons(),
      onRoiChange: roi => updateRoiUI(roi),
      onZoomChange: pct => { $('btn-zoom-reset').textContent = `${pct}%`; }
    });

    editor.setStyle({
      color: settings.markerColor,
      showNumbers: settings.showNumbers,
      markerSize: settings.markerSize
    });

    syncSettingsUI();
    updateWorkspaceButtons();
    refreshHistoryBadge();
    initPWA();

    window.addEventListener('online', updateNetworkPill);
    window.addEventListener('offline', updateNetworkPill);

    // Navigation
    document.querySelectorAll('.nav button[data-page]').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.page));
    });

    // Capture buttons
    $('btn-live-camera').addEventListener('click', openLiveCamera);
    $('empty-btn-camera').addEventListener('click', openLiveCamera);
    $('btn-native-camera').addEventListener('click', () => $('input-camera').click());
    $('btn-pick-photo').addEventListener('click', () => $('input-gallery').click());
    $('empty-btn-gallery').addEventListener('click', () => $('input-gallery').click());

    $('input-camera').addEventListener('change', e => {
      handleFileSelected(e.target.files[0]);
      e.target.value = '';
    });
    $('input-gallery').addEventListener('change', e => {
      handleFileSelected(e.target.files[0]);
      e.target.value = '';
    });

    // Demo steel image loader (alternates real 266-bar construction-site rebar photo & 37-pipe sample)
    async function loadDemoImage() {
      const demoType = demoToggle % 2 === 0 ? 'rebar' : 'pipe';
      demoToggle++;
      settings = Dianshu.Storage.saveSettings({ steelType: demoType, sizeHint: 0, denseMode: false });
      syncSettingsUI();
      if (demoType === 'rebar') {
        await loadImageFromSource('./demo-rebar-266.jpg', {
          engineLabel: '真实工地螺纹钢实拍（实际 266 支）',
          spec: 'HRB400 螺纹钢实拍',
          batch: '工地高密示范捆',
          note: '实际人工标注 266 支'
        });
      } else {
        const demo = Dianshu.Detector.generateDemoSteelImage('pipe');
        await loadImageFromSource(demo.dataUrl, {
          engineLabel: `空心钢管示例图（实际 ${demo.groundTruth} 支）`,
          spec: '无缝钢管 Φ48',
          batch: 'B区-示例捆',
          note: '系统生成测试图'
        });
      }
      runOfflineDetection();
    }
    $('btn-load-demo').addEventListener('click', loadDemoImage);
    $('empty-btn-demo').addEventListener('click', loadDemoImage);

    // Live camera modal actions
    $('btn-camera-close').addEventListener('click', closeLiveCamera);
    $('btn-camera-shutter').addEventListener('click', captureFromLiveCamera);
    $('btn-camera-torch').addEventListener('click', toggleTorch);
    $('btn-camera-switch').addEventListener('click', () => {
      cameraFacing = cameraFacing === 'environment' ? 'user' : 'environment';
      startCameraStream();
    });
    $('btn-camera-fallback').addEventListener('click', () => {
      closeLiveCamera();
      $('input-camera').click();
    });

    // Zoom controls
    $('btn-zoom-in').addEventListener('click', () => editor.zoomBy(1.32));
    $('btn-zoom-out').addEventListener('click', () => editor.zoomBy(1 / 1.32));
    $('btn-zoom-reset').addEventListener('click', () => editor.resetView());

    // Tool mode selector
    const toolHints = {
      smart: '点击空处加点 · 点击已有圆点删点 · 双指捏合或滚轮缩放',
      add: '仅加点模式：点击任意端面持续加点（不会误删已有圆点）',
      remove: '仅删点模式：点击多余圆点即可快速移除',
      roi: '框选模式：按住并拖动框出目标钢材捆，松开后点击自动识别'
    };
    document.querySelectorAll('.segmented button[data-tool]').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.segmented button[data-tool]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const tool = btn.dataset.tool;
        editor.setTool(tool);
        $('hud-hint').textContent = toolHints[tool] || toolHints.smart;
      });
    });

    $('btn-clear-roi').addEventListener('click', () => {
      editor.clearRoi();
      showToast('已清除识别选区，恢复全图识别');
    });
    $('btn-undo').addEventListener('click', () => editor.undo());
    $('btn-redo').addEventListener('click', () => editor.redo());
    $('btn-clear-points').addEventListener('click', () => {
      if (editor.points.length && confirm(`确定清空当前全部 ${editor.points.length} 个标点吗？`)) {
        editor.clearPoints();
      }
    });

    // Steel type pills
    document.querySelectorAll('.pill[data-steel]').forEach(btn => {
      btn.addEventListener('click', () => {
        settings = Dianshu.Storage.saveSettings({ steelType: btn.dataset.steel });
        syncSettingsUI();
      });
    });

    // Offline YOLO model selector pills (clicking switches model & immediately re-runs if image loaded)
    document.querySelectorAll('.model-pill[data-yolo]').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextModel = btn.dataset.yolo;
        settings = Dianshu.Storage.saveSettings({ yoloModel: nextModel, steelType: 'rebar' });
        syncSettingsUI();
        if (editor && editor.image) {
          runOfflineDetection();
        } else {
          const info = Dianshu.YoloEngine.getModelInfo(nextModel);
          showToast(`已切换至 ${info.shortName}（${info.desc}）`);
        }
      });
    });

    // Detection buttons
    $('btn-detect-offline').addEventListener('click', runOfflineDetection);
    $('btn-detect-ai').addEventListener('click', runAIDetection);

    if ($('chk-dense-mode')) {
      $('chk-dense-mode').addEventListener('change', e => {
        settings = Dianshu.Storage.saveSettings({ denseMode: e.target.checked });
      });
    }

    if ($('btn-preload-yolo')) {
      $('btn-preload-yolo').addEventListener('click', async () => {
        const btn = $('btn-preload-yolo');
        const status = $('yolo-cache-status');
        btn.disabled = true;
        status.textContent = '正在依次离线缓存 3 套 YOLO 模型（总计约 70MB 含推理引擎）…';
        try {
          await Dianshu.YoloEngine.preloadAllModels(settings.yoloModel, msg => { status.textContent = msg; });
          status.textContent = '✅ 全部 3 套模型已缓存到本机，断网可随时切换！';
          showToast('全部 3 套离线 YOLO 模型已缓存完成');
        } catch (err) {
          status.textContent = `❌ 缓存失败：${err.message}`;
        } finally {
          btn.disabled = false;
        }
      });
    }

    // Offline CV tuning sliders
    $('slider-sensitivity').addEventListener('input', e => {
      const val = Number(e.target.value);
      $('out-sensitivity').textContent = String(val);
      settings = Dianshu.Storage.saveSettings({ sensitivity: val });
    });
    $('slider-sensitivity').addEventListener('change', () => {
      if (editor && editor.image) runOfflineDetection();
    });

    $('slider-size').addEventListener('input', e => {
      const val = Number(e.target.value);
      $('out-size').textContent = val === 0 ? '自动' : `${val}`;
      settings = Dianshu.Storage.saveSettings({ sizeHint: val });
    });
    $('slider-size').addEventListener('change', () => {
      if (editor && editor.image) runOfflineDetection();
    });

    // Marker appearance controls
    document.querySelectorAll('.swatch[data-color]').forEach(btn => {
      btn.addEventListener('click', () => {
        const color = btn.dataset.color;
        settings = Dianshu.Storage.saveSettings({ markerColor: color });
        editor.setStyle({ color });
        syncSettingsUI();
      });
    });

    $('chk-show-numbers').addEventListener('change', e => {
      const showNumbers = e.target.checked;
      settings = Dianshu.Storage.saveSettings({ showNumbers });
      editor.setStyle({ showNumbers });
    });

    $('slider-marker-size').addEventListener('input', e => {
      const markerSize = Number(e.target.value);
      settings = Dianshu.Storage.saveSettings({ markerSize });
      editor.setStyle({ markerSize });
      $('out-marker-size').textContent = markerSize <= 9 ? '小' : (markerSize >= 16 ? '大' : '中');
    });

    // Save & Export
    $('btn-save-record').addEventListener('click', saveCurrentRecord);
    $('btn-export-image').addEventListener('click', exportAnnotatedImage);

    // History interactions
    $('history-search').addEventListener('input', refreshHistory);
    $('btn-copy-summary').addEventListener('click', copyTodaySummary);
    if ($('btn-export-dataset')) {
      $('btn-export-dataset').addEventListener('click', async () => {
        const list = await refreshHistoryBadge();
        if (!list.length) {
          showToast('暂无保存的历史记录可导出');
          return;
        }
        const payload = {
          exportedAt: new Date().toISOString(),
          count: list.length,
          records: list.map(r => ({
            id: r.id,
            createdAt: r.createdAt,
            steelType: r.steelType,
            spec: r.spec,
            batch: r.batch,
            note: r.note,
            count: r.count,
            points: r.points,
            roi: r.roi,
            imageDataUrl: r.imageDataUrl || r.thumbnail
          }))
        };
        const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `钢材留底样本_${list.length}张_${formatDateKey(Date.now())}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        showToast(`已导出 ${list.length} 张留底样本（含图片与标点坐标）`);
      });
    }
    $('btn-clear-history').addEventListener('click', async () => {
      if (!historyCache.length) return;
      if (confirm(`确定清空全部 ${historyCache.length} 条本地点数记录吗？清空后无法恢复。`)) {
        await Dianshu.Storage.clearRecords();
        await refreshHistory();
        showToast('已清空所有本地记录');
      }
    });

    $('history-list').addEventListener('click', async e => {
      const openBtn = e.target.closest('button[data-open-id]');
      if (openBtn) {
        const rec = await Dianshu.Storage.getRecord(openBtn.dataset.openId);
        if (!rec) return;
        settings = Dianshu.Storage.saveSettings({ steelType: rec.steelType || 'rebar' });
        syncSettingsUI();
        switchTab('count');
        await loadImageFromSource(rec.imageDataUrl || rec.thumbnail, {
          recordId: rec.id,
          points: rec.points || [],
          roi: rec.roi || null,
          engineLabel: `历史记录 · ${formatTime(rec.createdAt)}`,
          spec: rec.spec || '',
          batch: rec.batch || '',
          note: rec.note || ''
        });
        showToast(`已载入历史记录（${rec.count} 支），可继续增删标点或导出`);
        return;
      }

      const delBtn = e.target.closest('button[data-del-id]');
      if (delBtn) {
        if (confirm('确定删除这条点数记录吗？')) {
          await Dianshu.Storage.deleteRecord(delBtn.dataset.delId);
          await refreshHistory();
          showToast('已删除记录');
        }
      }
    });

    // Settings tab interactions
    document.querySelectorAll('.chip[data-preset]').forEach(btn => {
      btn.addEventListener('click', () => {
        const preset = Dianshu.AIVision.PRESETS[btn.dataset.preset];
        if (!preset) return;
        $('ai-provider').value = preset.provider;
        $('ai-base-url').value = preset.baseUrl;
        $('ai-model').value = preset.model;
        showToast(`已填入 ${btn.textContent} 模板，粘贴 API Key 后保存即可`);
      });
    });

    $('btn-save-ai').addEventListener('click', () => {
      settings = Dianshu.Storage.saveSettings({
        provider: $('ai-provider').value,
        baseUrl: $('ai-base-url').value.trim(),
        model: $('ai-model').value.trim(),
        apiKey: $('ai-api-key').value.trim()
      });
      syncSettingsUI();
      $('ai-test-status').textContent = '配置已保存到本机浏览器。';
      showToast('AI 配置已保存');
    });

    $('btn-clear-ai').addEventListener('click', () => {
      $('ai-api-key').value = '';
      settings = Dianshu.Storage.saveSettings({ apiKey: '' });
      syncSettingsUI();
      $('ai-test-status').textContent = '已清除本地保存的 API Key。';
      showToast('已清除 API Key');
    });

    $('btn-test-ai').addEventListener('click', async () => {
      const cfg = {
        provider: $('ai-provider').value,
        baseUrl: $('ai-base-url').value.trim(),
        model: $('ai-model').value.trim(),
        apiKey: $('ai-api-key').value.trim()
      };
      $('ai-test-status').textContent = '正在测试连接…';
      try {
        const msg = await Dianshu.AIVision.testConnection(cfg);
        $('ai-test-status').textContent = `✅ ${msg}`;
        showToast('AI 接口连接测试成功');
      } catch (err) {
        $('ai-test-status').textContent = `❌ ${err.message}`;
        showToast('连接测试失败，请检查 Key 或网络');
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);
