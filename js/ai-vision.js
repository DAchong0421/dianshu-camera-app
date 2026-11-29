(function (global) {
  'use strict';

  const Dianshu = global.Dianshu = global.Dianshu || {};

  const PRESETS = {
    gemini: {
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      model: 'gemini-3.8-flash'
    },
    dashscope: {
      provider: 'openai',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen2.5-vl-72b-instruct'
    },
    siliconflow: {
      provider: 'openai',
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: 'Qwen/Qwen2.5-VL-72B-Instruct'
    },
    openai: {
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o'
    }
  };

  function steelLabel(steelType) {
    if (steelType === 'pipe') return 'hollow steel pipes / tubes (空心钢管端面)';
    if (steelType === 'square') return 'square or rectangular steel bars / tubes (方钢/矩形钢材端面)';
    return 'steel rebars / round steel bars (螺纹钢/圆钢端面)';
  }

  function buildPrompt(steelType) {
    return [
      `Locate EVERY visible cross-section end face of ${steelLabel(steelType)} in this image for accurate counting.`,
      'Return ONLY a valid JSON object matching this exact structure:',
      '{"points": [[y, x], [y, x], ...]}',
      'Rules:',
      '1. Each [y, x] is the CENTER point of one individual steel bar/pipe end face.',
      '2. Coordinates MUST be integers normalized to 0..1000 (y=0 is top, y=1000 is bottom; x=0 is left, x=1000 is right).',
      '3. Mark every visible end face exactly once, including partially shadowed or edge bars. Do not mark straps, background debris, or labels.',
      '4. Output raw JSON only, no markdown fences or explanation.'
    ].join('\n');
  }

  function cropToBase64(image, roi, maxSide = 1280) {
    const imgW = image.naturalWidth || image.width;
    const imgH = image.naturalHeight || image.height;
    const box = roi && roi.w >= 20 && roi.h >= 20
      ? { x: roi.x, y: roi.y, w: roi.w, h: roi.h }
      : { x: 0, y: 0, w: imgW, h: imgH };

    const ratio = Math.min(1, maxSide / Math.max(box.w, box.h));
    const w = Math.max(32, Math.round(box.w * ratio));
    const h = Math.max(32, Math.round(box.h * ratio));

    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');
    ctx.drawImage(image, box.x, box.y, box.w, box.h, 0, 0, w, h);
    const dataUrl = c.toDataURL('image/jpeg', 0.88);
    return {
      base64: dataUrl.split(',')[1],
      dataUrl,
      box
    };
  }

  function extractJson(text) {
    if (!text) throw new Error('模型未返回有效文本');
    const trimmed = text.trim();
    try {
      return JSON.parse(trimmed);
    } catch (_) {
      const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
      if (fenced) return JSON.parse(fenced[1].trim());
      const start = trimmed.indexOf('{');
      const end = trimmed.lastIndexOf('}');
      if (start !== -1 && end > start) {
        return JSON.parse(trimmed.slice(start, end + 1));
      }
      const arrStart = trimmed.indexOf('[');
      const arrEnd = trimmed.lastIndexOf(']');
      if (arrStart !== -1 && arrEnd > arrStart) {
        return JSON.parse(trimmed.slice(arrStart, arrEnd + 1));
      }
      throw new Error('无法解析模型返回的坐标 JSON');
    }
  }

  function parseNormalizedPoints(parsed, box) {
    const raw = [];
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed.points || parsed.boxes || parsed.items || parsed.detections || []);

    for (const item of list) {
      if (Array.isArray(item)) {
        if (item.length === 2 && isFinite(item[0]) && isFinite(item[1])) {
          raw.push({ yNorm: Number(item[0]), xNorm: Number(item[1]) });
        } else if (item.length === 4 && item.every(n => isFinite(n))) {
          // [ymin, xmin, ymax, xmax]
          raw.push({
            yNorm: (Number(item[0]) + Number(item[2])) / 2,
            xNorm: (Number(item[1]) + Number(item[3])) / 2
          });
        }
      } else if (item && typeof item === 'object') {
        if (Array.isArray(item.point) && item.point.length === 2) {
          raw.push({ yNorm: Number(item.point[0]), xNorm: Number(item.point[1]) });
        } else if (Array.isArray(item.box_2d) && item.box_2d.length === 4) {
          raw.push({
            yNorm: (Number(item.box_2d[0]) + Number(item.box_2d[2])) / 2,
            xNorm: (Number(item.box_2d[1]) + Number(item.box_2d[3])) / 2
          });
        } else if (isFinite(item.x) && isFinite(item.y)) {
          raw.push({ yNorm: Number(item.y), xNorm: Number(item.x) });
        }
      }
    }

    // Detect if model returned 0..1 normalized coords instead of 0..1000
    const maxCoord = raw.reduce((m, p) => Math.max(m, Math.abs(p.xNorm), Math.abs(p.yNorm)), 0);
    const divisor = maxCoord > 0 && maxCoord <= 1.05 ? 1 : 1000;

    const mapped = [];
    for (const p of raw) {
      const nx = p.xNorm / divisor;
      const ny = p.yNorm / divisor;
      if (nx < 0 || nx > 1 || ny < 0 || ny > 1) continue;
      mapped.push({
        x: box.x + nx * box.w,
        y: box.y + ny * box.h
      });
    }

    // Deduplicate near-identical points returned by AI
    const minDist = Math.max(6, Math.min(box.w, box.h) * 0.012);
    const deduped = [];
    for (const pt of mapped) {
      let dup = false;
      for (const ex of deduped) {
        if (Math.hypot(pt.x - ex.x, pt.y - ex.y) < minDist) {
          dup = true;
          break;
        }
      }
      if (!dup) deduped.push(pt);
    }

    return Dianshu.Detector ? Dianshu.Detector.sortReadingOrder(deduped, minDist * 2.2) : deduped;
  }

  async function callGemini(config, base64, prompt) {
    const base = (config.baseUrl || PRESETS.gemini.baseUrl).replace(/\/+$/, '');
    const model = (config.model || PRESETS.gemini.model).trim();
    const url = `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    const body = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            { inlineData: { mimeType: 'image/jpeg', data: base64 } }
          ]
        }
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            points: {
              type: 'ARRAY',
              items: {
                type: 'ARRAY',
                items: { type: 'INTEGER' }
              }
            }
          },
          required: ['points']
        }
      }
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': config.apiKey.trim()
      },
      body: JSON.stringify(body)
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini 接口返回 ${res.status}：${errText.slice(0, 180) || res.statusText}`);
    }

    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
    return text;
  }

  async function callOpenAICompat(config, dataUrl, prompt) {
    const base = (config.baseUrl || PRESETS.openai.baseUrl).replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const model = (config.model || PRESETS.openai.model).trim();

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey.trim()}`
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: dataUrl } }
            ]
          }
        ]
      })
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`AI 接口返回 ${res.status}：${errText.slice(0, 180) || res.statusText}`);
    }

    const data = await res.json();
    return data?.choices?.[0]?.message?.content || '';
  }

  async function detectWithAI(image, options) {
    const opts = options || {};
    const config = opts.config || {};
    if (!config.apiKey || !config.apiKey.trim()) {
      throw new Error('请先在「识别设置」中填写 AI 视觉模型 API Key');
    }
    if (!navigator.onLine) {
      throw new Error('当前处于断网状态，无法调用云端 AI；请使用「离线本地识别」');
    }

    const { base64, dataUrl, box } = cropToBase64(image, opts.roi, 1280);
    const prompt = buildPrompt(opts.steelType || 'rebar');

    const rawText = config.provider === 'gemini'
      ? await callGemini(config, base64, prompt)
      : await callOpenAICompat(config, dataUrl, prompt);

    const parsed = extractJson(rawText);
    const points = parseNormalizedPoints(parsed, box);
    return { points };
  }

  async function testConnection(config) {
    if (!config || !config.apiKey || !config.apiKey.trim()) {
      throw new Error('请先输入 API Key');
    }
    const base = (config.baseUrl || (config.provider === 'gemini' ? PRESETS.gemini.baseUrl : PRESETS.openai.baseUrl)).replace(/\/+$/, '');
    const model = (config.model || '').trim();

    if (config.provider === 'gemini') {
      const url = `${base}/v1beta/models/${encodeURIComponent(model || PRESETS.gemini.model)}:generateContent`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': config.apiKey.trim()
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Reply with OK only.' }] }]
        })
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        throw new Error(`连接失败 (${res.status})：${t.slice(0, 140)}`);
      }
      return '连接成功，Gemini 视觉模型可用！';
    } else {
      const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${config.apiKey.trim()}`
        },
        body: JSON.stringify({
          model: model || PRESETS.openai.model,
          messages: [{ role: 'user', content: 'Reply with OK only.' }],
          max_tokens: 8
        })
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        throw new Error(`连接失败 (${res.status})：${t.slice(0, 140)}`);
      }
      return '连接成功，OpenAI 兼容视觉接口可用！';
    }
  }

  Dianshu.AIVision = {
    PRESETS,
    detectWithAI,
    testConnection
  };
})(window);
