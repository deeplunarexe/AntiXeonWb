(function () {
  let currentBatchOffset = 0;
  let isStopRequested = false;
  let cachedApiKey = null;
  let cachedFxRates = null;
  let cachedSettings = {
    aiProvider: 'gemini',
    enableOnnxOcr: true,
    enableTransformer: true,
    localOnlyMode: false,
    forceGeminiAnalysis: false,
    isRfUser: false
  };

  const HIGH_PRICE_GEMINI_THRESHOLD_RUB = 100000;

  async function loadExtensionSettings() {
    const data = await chrome.storage.local.get([
      'aiProvider',
      'geminiApiKey',
      'openrouterApiKey',
      'groqApiKey',
      'enableOnnxOcr',
      'enableTransformer',
      'localOnlyMode',
      'forceGeminiAnalysis',
      'isRfUser'
    ]);
    const provider = data.aiProvider || 'gemini';
    const keyByProvider = {
      gemini: data.geminiApiKey || null,
      openrouter: data.openrouterApiKey || null,
      groq: data.groqApiKey || null
    };
    cachedApiKey = keyByProvider[provider] || null;
    cachedSettings = {
      aiProvider: provider,
      enableOnnxOcr: data.enableOnnxOcr !== undefined ? Boolean(data.enableOnnxOcr) : true,
      enableTransformer: data.enableTransformer !== undefined ? Boolean(data.enableTransformer) : true,
      localOnlyMode: Boolean(data.localOnlyMode),
      forceGeminiAnalysis: Boolean(data.forceGeminiAnalysis),
      isRfUser: Boolean(data.isRfUser)
    };
    return { apiKey: cachedApiKey, settings: cachedSettings };
  }

  /**
   * Guards against LLM returning a status digit that contradicts its own Russian explanation
   * (e.g. writing "цена соответствует рыночной, обмана нет" with status "3", or "устаревший Celeron" with status "2").
   */
  function reconcileStatusWithReason(statusCode, reason) {
    let code = String(statusCode || '2');
    const txt = String(reason || '').toLowerCase();
    if (!txt) return code;

    const saysScam = /(?:скам|подмен|обман|фейк|аналог\s*i|xeon|зеон|демпинг)/i.test(txt) && !/(?:не\s+скам|обмана\s+нет|признаков\s+(?:прямого\s+)?обмана\s+нет)/i.test(txt);
    const saysObsolete = /(?:устаревш|celeron|pentium|rx\s*580|rx\s*550|gtx\s*1050|gtx\s*960|gt\s*730|прошлых\s+лет|слабый\s+офисный)/i.test(txt);
    const saysOverprice = /(?:сильно\s+завышен|оверпрайс|цена\s+завышен|переплат|выше\s+рыночн)/i.test(txt);
    const saysFairPrice = /(?:цена\s+соответствует\s+рыночн|адекватн(?:ая|ой)\s+цен|цена\s+адекватн|нормальн(?:ая|ой)\s+цен)/i.test(txt);

    // Obsolete hardware at honest/fair price -> ALWAYS status "4" (Устаревшее железо), never "2" or "1"
    if (saysObsolete && !saysScam) {
      if (saysOverprice && code === '3') return '3';
      return '4';
    }
    // Fair price & no scam & not obsolete, but LLM accidentally put "3" -> status "2"
    if (code === '3' && saysFairPrice && !saysOverprice && !saysScam && !saysObsolete) {
      return '2';
    }
    // Explicitly says overpriced & not scam, but LLM accidentally put "2" -> status "3"
    if (code === '2' && saysOverprice && !saysFairPrice && !saysScam) {
      return '3';
    }
    return code;
  }

  function extractJsonFromText(raw) {
    const cleaned = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    try {
      return JSON.parse(cleaned);
    } catch (_) {
      const arrMatch = cleaned.match(/\[[\s\S]*\]/);
      if (arrMatch) {
        try { return JSON.parse(arrMatch[0]); } catch (_) {}
      }
      const objMatch = cleaned.match(/\{[\s\S]*\}/);
      if (objMatch) {
        try { return JSON.parse(objMatch[0]); } catch (_) {}
      }
      return null;
    }
  }

  let cachedOpenRouterFreeModels = null;

  async function getOpenRouterFreeModels(requireVision = false) {
    const cacheKey = requireVision ? 'orFreeVlModels' : 'orFreeTextModels';
    const tsKey = 'orFreeModelsTs';

    if (cachedOpenRouterFreeModels && cachedOpenRouterFreeModels[cacheKey]?.length) {
      return cachedOpenRouterFreeModels[cacheKey];
    }

    try {
      const stored = await chrome.storage.local.get(['orFreeVlModels', 'orFreeTextModels', tsKey]);
      if (stored[tsKey] && Date.now() - stored[tsKey] < 6 * 3600 * 1000 && stored[cacheKey]?.length) {
        cachedOpenRouterFreeModels = {
          orFreeVlModels: stored.orFreeVlModels || ['openrouter/free'],
          orFreeTextModels: stored.orFreeTextModels || ['openrouter/free']
        };
        return cachedOpenRouterFreeModels[cacheKey];
      }

      const res = await fetch('https://openrouter.ai/api/v1/models');
      if (res.ok) {
        const json = await res.json();
        const all = Array.isArray(json?.data) ? json.data : [];

        const scoreModel = (m) => {
          const id = (m.id || '').toLowerCase();
          let s = 0;
          if (id.includes('qwen')) s += 40;
          if (id.includes('gemma')) s += 35;
          if (id.includes('nemotron')) s += 30;
          if (id.includes('llama')) s += 25;
          if (id.includes('mistral')) s += 20;
          if (id.includes('vl')) s += 15;
          if (id.includes('reasoning')) s -= 5;
          return s + Math.min(10, Math.floor((m.context_length || 0) / 100000));
        };

        const freeText = all.filter((m) => {
          const id = String(m.id || '');
          const outMods = m.architecture?.output_modalities || ['text'];
          return id.endsWith(':free') && outMods.includes('text') && !/lyria|whisper|tts/i.test(id);
        });

        const freeVl = freeText
          .filter((m) => (m.architecture?.input_modalities || []).includes('image'))
          .sort((a, b) => scoreModel(b) - scoreModel(a))
          .map((m) => m.id)
          .slice(0, 6);

        const freeGeneral = freeText
          .sort((a, b) => scoreModel(b) - scoreModel(a))
          .map((m) => m.id)
          .slice(0, 6);

        if (!freeVl.includes('openrouter/free')) freeVl.push('openrouter/free');
        if (!freeGeneral.includes('openrouter/free')) freeGeneral.push('openrouter/free');

        cachedOpenRouterFreeModels = {
          orFreeVlModels: freeVl,
          orFreeTextModels: freeGeneral
        };
        chrome.storage.local.set({
          orFreeVlModels: freeVl,
          orFreeTextModels: freeGeneral,
          [tsKey]: Date.now()
        });
        return cachedOpenRouterFreeModels[cacheKey];
      }
    } catch (_) {}

    return ['openrouter/free'];
  }

  async function callOpenAICompatProvider(provider, apiKey, promptText) {
    const isGroq = provider === 'groq';
    const endpoint = isGroq
      ? 'https://api.groq.com/openai/v1/chat/completions'
      : 'https://openrouter.ai/api/v1/chat/completions';
    const models = isGroq
      ? ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant']
      : await getOpenRouterFreeModels(false);

    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    };
    if (!isGroq) {
      headers['HTTP-Referer'] = 'https://github.com/AntiXeonWb';
      headers['X-Title'] = 'AntiXeonWb';
    }

    let lastErr = 'Ошибка запроса';
    for (const model of models) {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model,
            temperature: 0.1,
            max_tokens: 700,
            messages: [
              {
                role: 'system',
                content: 'Ты — строгий эксперт по анти-скаму ПК и ноутбуков на маркетплейсах. Отвечай ТОЛЬКО валидным JSON без markdown.'
              },
              { role: 'user', content: promptText }
            ]
          })
        });
        const data = await res.json();
        if (res.ok && data?.choices?.[0]?.message?.content) {
          return data.choices[0].message.content;
        }
        lastErr = data?.error?.message || `HTTP ${res.status}`;
      } catch (err) {
        lastErr = err?.message || 'Ошибка сети';
      }
    }
    throw new Error(lastErr);
  }

  /**
   * Compact text+OCR batch analysis for OpenRouter / Groq (fits comfortably inside Groq 8k TPM!).
   */
  async function analyzeBatchWithOpenAICompat(items, apiKey, provider) {
    const liveRates = await getLiveCurrencyRates();
    // Keep batches small (max 3 items per request for Groq 8k TPM safety)
    const chunkSize = provider === 'groq' ? 3 : 5;
    const allOut = [];

    for (let start = 0; start < items.length; start += chunkSize) {
      const sub = items.slice(start, start + chunkSize);
      const itemsBlock = sub
        .map(
          (it, idx) =>
            `ID ${idx + 1}: Заголовок="${it.title}" | Цена="${it.price}" | ТТХ/OCR="${(it.specs || '').slice(0, 650)}"`
        )
        .join('\n');

      const prompt =
        `Курсы: ${liveRates}. RTX 5050/5060/5070/5080/5090 — настоящие видеокарты 2025-2026.\n` +
        `Строго 4 статуса:\n` +
        `"1" = Скам/обман (Xeon, аналог i7/i9, подмена модели, фейк-ноут, демпинг).\n` +
        `"2" = Оптимальная честная сборка/ноутбук (современное железо по адекватной цене, включая честные современные бюджетные модели вроде Core 3 100U / i3-1215U).\n` +
        `"3" = Высокая цена / оверпрайс (железо современное и честное, но цена завышена >25% от рынка).\n` +
        `"4" = Устаревшее железо (честно указанные старые/слабые компоненты: Celeron N5095/J4125, Pentium, старый Core 2–9 поколений, RX 580/550, RX Vega, GTX 1050 Ti/960/750 по нормальной цене — НЕ ставь им "2" и НЕ ставь "1"!).\n` +
        `Товары:\n${itemsBlock}\n` +
        `Верни ТОЛЬКО JSON-массив: [{"id":1,"status":"4","reason":"кратко на русском"}]`;

      const raw = await callOpenAICompatProvider(provider, apiKey, prompt);
      const parsed = extractJsonFromText(raw) || [];
      sub.forEach((_, idx) => {
        const found = Array.isArray(parsed)
          ? parsed.find((r) => Number(r.id) === idx + 1) || parsed[idx]
          : null;
        const reason = found?.reason || 'Всё честно';
        const code = reconcileStatusWithReason(found ? found.status : '2', reason);
        allOut.push({
          statusCode: code,
          explanation: reason
        });
      });
    }
    return allOut;
  }

  async function analyzeSingleWithOpenAICompat(item, apiKey, provider, base64Image = null) {
    const liveRates = await getLiveCurrencyRates();
    const prompt =
      `Курсы: ${liveRates}. RTX 5050-5090 — реальные видеокарты.\n` +
      `Проверь товар на скам (Xeon, аналог i7/i9, фейк-ноут, демпинг) и адекватность цены (учитывай фото обложки).\n` +
      `Заголовок: ${item.title}\nЦена: ${item.price}\nДанные и OCR:\n${(item.specs || '').slice(0, 1800)}\n` +
      `Строго 4 статуса:\n` +
      `"1" = Скам/обман/демпинг;\n` +
      `"2" = Современное честное железо по адекватной цене;\n` +
      `"3" = Современное честное железо, но оверпрайс (>25% от рынка);\n` +
      `"4" = Устаревшее/слабое железо по нормальной цене (Celeron N5095/J4125, старый Core, RX 580, GTX 1050 Ti — если продаётся честно по адекватной цене, ставь СТРОГО "4", а НЕ "2" и НЕ "1"!).\n` +
      `Верни ТОЛЬКО JSON: {"status":"2","reason":"кратко на русском"}`;

    // For OpenRouter single/selected queries with image: dynamically route through live :free VL models!
    if (provider === 'openrouter' && base64Image) {
      const visionModels = await getOpenRouterFreeModels(true);
      for (const model of visionModels) {
        try {
          const userContent = [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64Image}` } }
          ];

          const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
              'HTTP-Referer': 'https://github.com/AntiXeonWb',
              'X-Title': 'AntiXeonWb'
            },
            body: JSON.stringify({
              model,
              temperature: 0.1,
              max_tokens: 500,
              messages: [
                {
                  role: 'system',
                  content: 'Ты — строгий эксперт по анти-скаму ПК и ноутбуков. Отвечай ТОЛЬКО валидным JSON.'
                },
                { role: 'user', content: userContent }
              ]
            })
          });
          const data = await res.json();
          if (res.ok && data?.choices?.[0]?.message?.content) {
            const parsed = extractJsonFromText(data.choices[0].message.content) || {};
            const reason = parsed.reason || 'Всё честно';
            return {
              statusCode: reconcileStatusWithReason(parsed.status || '2', reason),
              explanation: reason
            };
          }
        } catch (_) {}
      }
    }

    const raw = await callOpenAICompatProvider(provider, apiKey, prompt);
    const parsed = extractJsonFromText(raw) || {};
    const reason = parsed.reason || 'Всё честно';
    return {
      statusCode: reconcileStatusWithReason(parsed.status || '2', reason),
      explanation: reason
    };
  }

  async function getLiveFxRatesPerRub() {
    if (cachedFxRates) return cachedFxRates;
    try {
      const stored = await chrome.storage.local.get(['fxRatesPerRub', 'fxRatesTs']);
      if (stored.fxRatesPerRub && stored.fxRatesTs && Date.now() - stored.fxRatesTs < 12 * 3600 * 1000) {
        cachedFxRates = stored.fxRatesPerRub;
        return cachedFxRates;
      }
      const res = await fetch('https://open.er-api.com/v6/latest/RUB');
      if (res.ok) {
        const data = await res.json();
        if (data && data.rates) {
          cachedFxRates = {
            RUB: 1,
            KZT: data.rates.KZT || 5.4,
            BYN: data.rates.BYN || 0.035,
            UZS: data.rates.UZS || 145,
            AMD: data.rates.AMD || 4.3,
            KGS: data.rates.KGS || 0.98,
            USD: data.rates.USD || 0.011,
            EUR: data.rates.EUR || 0.010
          };
          chrome.storage.local.set({ fxRatesPerRub: cachedFxRates, fxRatesTs: Date.now() });
          return cachedFxRates;
        }
      }
    } catch (_) {}
    return null;
  }

  async function runTransformerForCard(itemData, ocrText, marketPriceRub = 0) {
    if (!cachedSettings.enableTransformer || typeof window.AntiXeonLocal?.encodeForTransformer !== 'function') {
      return { ok: false, skipped: true };
    }
    try {
      const fxRates = await getLiveFxRatesPerRub();
      const encoded = window.AntiXeonLocal.encodeForTransformer({
        title: itemData.title,
        specs: itemData.rawSpecs,
        description: itemData.rawDescription,
        ocrText,
        price: itemData.price,
        fxRates,
        hostname: window.location.hostname,
        marketPriceRub
      });
      const res = await chrome.runtime.sendMessage({
        type: 'RUN_TRANSFORMER',
        tokenIds: encoded.tokenIds,
        segmentIds: encoded.segmentIds
      });
      return {
        ...(res || { ok: false }),
        debugTokens: encoded.debugTokens,
        nativePrice: encoded.nativePrice,
        fairPriceNative: encoded.fairPriceNative,
        priceRub: encoded.priceRub,
        fairPriceRub: encoded.fairPriceRub,
        priceRatio: encoded.priceRatio,
        usdToRub: encoded.usdToRub,
        currency: encoded.currency,
        currencySymbol: encoded.currencySymbol
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  function getOriginalImageUrl(imgElement) {
    if (!imgElement) return '';
    let src = imgElement.currentSrc || imgElement.src || imgElement.getAttribute('data-src') || '';
    if (!src || src.startsWith('data:image/svg')) return '';
    // Wildberries: upgrade thumbnail (/c246x328/, /c516x688/, /tm/) to full-res /big/ for sharp OCR
    if (/wbbasket\.ru|wbstatic\.net/i.test(src)) {
      src = src.replace(/\/images\/(?:c\d+x\d+|tm)\//i, '/images/big/');
    }
    // Ozon: upgrade small /wc250/ or /wc500/ preview to /wc1000/ for sharp OCR
    if (/ozone\.ru|ozon\.ru/i.test(src)) {
      src = src.replace(/\/wc(?:250|350|500)\//i, '/wc1000/');
    }
    return src;
  }

  async function runOnnxOcrForCard(imgElement) {
    if (!cachedSettings.enableOnnxOcr || !imgElement) {
      return { ok: false, text: '', skipped: true };
    }
    const originalUrl = getOriginalImageUrl(imgElement);
    if (!originalUrl) {
      return { ok: false, text: '', skipped: true };
    }

    try {
      const response = await chrome.runtime.sendMessage({
        type: 'RUN_ONNX_OCR',
        imageUrl: originalUrl,
        dataUrl: null
      });
      if (response && response.ok) {
        return response;
      }
      // Fallback: if direct fetch in offscreen failed (e.g., strict referrer), send original-res dataUrl
      const origBase64 = await getImageBase64(imgElement);
      if (origBase64) {
        const retryRes = await chrome.runtime.sendMessage({
          type: 'RUN_ONNX_OCR',
          imageUrl: null,
          dataUrl: `data:image/jpeg;base64,${origBase64}`
        });
        if (retryRes && retryRes.ok) return retryRes;
      }
      return response || { ok: false, text: '' };
    } catch (err) {
      console.warn('[AntiXeonWb] ONNX OCR error:', err);
      return { ok: false, text: '', error: err?.message || String(err) };
    }
  }

  /**
   * Hybrid cascade:
   * 1) Fast text cross-check (Title vs Specs/Description)
   * 2) ONNX OCR on ORIGINAL full-res cover image + 3-way Fuzzy/Regex cross-check
   * 3) Optional Gemini escalation (using COMPRESSED 360px image) only for ambiguous cards when key is set
   */
  async function analyzeCardLocallyWithOcr(itemData, marketPriceRub = 0) {
    if (typeof window.AntiXeonLocal === 'undefined') {
      return {
        decided: false,
        needsGemini: true,
        statusCode: '2',
        explanation: 'Локальный модуль не загружен.',
        ocrText: ''
      };
    }

    // Pass 1: instant text cross-check (Title vs Specs/Description)
    const textOnlyResult = window.AntiXeonLocal.analyzeCardLocally({
      title: itemData.title,
      specs: itemData.rawSpecs,
      description: itemData.rawDescription,
      ocrText: '',
      price: itemData.price
    });

    // If Pass 1 already caught a 95%+ conflict (e.g. Title=i7 vs WB card.json=Xeon), skip OCR to save time
    if (textOnlyResult.decided && textOnlyResult.statusCode === '1' && textOnlyResult.confidence >= 95) {
      return { ...textOnlyResult, ocrText: '' };
    }

    // Pass 2: run ONNX OCR on original cover image and re-run 3-way cross-check
    const ocrRes = await runOnnxOcrForCard(itemData.firstImg);
    const ocrText = ocrRes && ocrRes.ok ? ocrRes.text : '';
    itemData.ocrText = ocrText;

    const fullLocalResult = window.AntiXeonLocal.analyzeCardLocally({
      title: itemData.title,
      specs: itemData.rawSpecs,
      description: itemData.rawDescription,
      ocrText,
      price: itemData.price
    });

    // Pass 3: MicroCrossTransformer (20K ONNX) with dynamic USD-indexed fair price (or DuckDuckGo median)
    const tfRes = await runTransformerForCard(itemData, ocrText, marketPriceRub);
    const fxRates = await getLiveFxRatesPerRub();
    const priceRub =
      tfRes?.priceRub ||
      window.AntiXeonLocal.parsePriceToRub?.(itemData.price, fxRates, window.location.hostname) ||
      0;

    let finalStatus = fullLocalResult.statusCode;
    let finalConf = fullLocalResult.confidence;
    let finalDecided = fullLocalResult.decided;
    let finalNeedsGemini = fullLocalResult.needsGemini;
    let finalExplanation = fullLocalResult.explanation;
    let finalSource = ocrText ? 'local+ocr' : 'local';

    if (tfRes && tfRes.ok) {
      // Hard Xeon / scam rule (>=95% confidence) cannot be overridden by transformer
      if (fullLocalResult.decided && fullLocalResult.statusCode === '1' && fullLocalResult.confidence >= 95) {
        finalStatus = '1';
        finalConf = Math.max(fullLocalResult.confidence, tfRes.probs?.scam || fullLocalResult.confidence);
        finalDecided = true;
        finalNeedsGemini = false;
      } else {
        finalStatus = tfRes.statusCode;
        finalConf = tfRes.confidence;
        finalDecided = tfRes.confidence >= 65;
        finalNeedsGemini = !finalDecided;
        finalSource = ocrText ? 'transformer+ocr' : 'transformer';

        // Deterministic guard: never allow "Optimal (2)" on obsolete hardware or >=1.40x overprice!
        const toks = tfRes.debugTokens || [];
        const hasObsoleteTok =
          toks.includes('CPU_OLD_INTEL') || toks.includes('CPU_LOW_END') || toks.includes('GPU_OBSOLETE');
        const ratio = tfRes.priceRatio || 0;

        if (finalStatus !== '1') {
          if (hasObsoleteTok) {
            if (ratio >= 1.5) {
              finalStatus = '3';
            } else {
              finalStatus = '4';
            }
          } else if (ratio >= 1.45 && finalStatus === '2') {
            finalStatus = '3';
          }
        }

        const hints = [];
        if (toks.includes('IS_LAPTOP')) hints.push('ноутбук');
        if (toks.includes('GPU_RTX5080_90')) hints.push('RTX 5080/5090');
        if (toks.includes('CUE_UNREAL_SPECS')) hints.push('нереальные ТТХ');
        if (toks.includes('CPU_FAKE_ULTRA')) hints.push('фейковый Core Ultra');
        if (toks.includes('CUE_ANALOG')) hints.push('уловка «аналог»');
        if (hasObsoleteTok) hints.push('устаревшее/слабое железо');
        const sym = tfRes.currencySymbol || '₽';
        const dispPrice = tfRes.nativePrice || priceRub;
        const dispFair = tfRes.fairPriceNative || tfRes.fairPriceRub;
        if (dispPrice > 0) hints.push(`цена ${dispPrice.toLocaleString('ru-RU')} ${sym}`);
        if (dispFair > 0 && ratio) {
          hints.push(`рынок ≈${dispFair.toLocaleString('ru-RU')} ${sym} (×${ratio})`);
        }
        const hintStr = hints.length ? ` (${hints.join(', ')})` : '';

        if (!fullLocalResult.decided || fullLocalResult.statusCode !== finalStatus || ratio >= 1.4 || hasObsoleteTok) {
          if (finalStatus === '1') {
            finalExplanation = `Трансформер (${finalConf}%): высокий риск скама / демпинга${hintStr}.`;
          } else if (finalStatus === '3') {
            finalExplanation = hasObsoleteTok
              ? `Устаревшее железо + оверпрайс${hintStr}.`
              : `Высокая цена / оверпрайс${hintStr}.`;
          } else if (finalStatus === '4') {
            finalExplanation = `Устаревшее железо${hintStr}.`;
          } else {
            finalExplanation = `Трансформер (${finalConf}%): характеристики и цена выглядят адекватно${hintStr}.`;
          }
        }

        // Append compact metrics line (detected CPU/GPU + Transformer probabilities)
        const d = fullLocalResult.diagnostics || {};
        const allCpus = Array.from(
          new Set([
            ...(d.titleProfile?.specificConsumerCpus || []),
            ...(d.specsProfile?.specificConsumerCpus || []),
            ...(d.titleProfile?.oldConsumerCpus || []),
            ...(d.specsProfile?.oldConsumerCpus || []),
            ...(d.titleProfile?.lowEndCpus || []),
            ...(d.specsProfile?.lowEndCpus || []),
            ...(d.titleProfile?.xeonOrServer || []),
            ...(d.specsProfile?.xeonOrServer || [])
          ])
        );
        const allGpus = Array.from(
          new Set([
            ...(d.titleProfile?.modernGpus || []),
            ...(d.specsProfile?.modernGpus || []),
            ...(d.titleProfile?.obsoleteGpus || []),
            ...(d.specsProfile?.obsoleteGpus || [])
          ])
        );
        const cpuStr = allCpus.length ? allCpus.slice(0, 2).join('/') : 'не распознан';
        const gpuStr = allGpus.length ? allGpus.slice(0, 2).join('/') : 'встройка/нет';
        const p = tfRes.probs || {};
        finalExplanation +=
          ` | 📊 CPU: ${cpuStr} • GPU: ${gpuStr}` +
          ` | 🧠 🔴${p.scam ?? 0}% 🟢${p.honest ?? 0}% 🟡${p.overprice ?? 0}% 🟣${p.obsolete ?? 0}%`;
      }
    }

    // High-price escalation (>= 100 000 RUB): escalate to Gemini for exact market price check (unless already 100% hard Xeon ban)
    if (priceRub >= HIGH_PRICE_GEMINI_THRESHOLD_RUB && !(fullLocalResult.decided && fullLocalResult.statusCode === '1' && fullLocalResult.confidence >= 95)) {
      finalNeedsGemini = true;
    }

    return {
      ...fullLocalResult,
      statusCode: finalStatus,
      confidence: finalConf,
      decided: finalDecided,
      needsGemini: finalNeedsGemini,
      explanation: finalExplanation,
      source: finalSource,
      priceRub,
      ocrText,
      ocrElapsedMs: ocrRes?.elapsedMs || 0
    };
  }

  async function analyzeItemsCascade(parsedItems, apiKey) {
    const useGemini = Boolean(apiKey) && !cachedSettings.localOnlyMode;
    const forceCloud = useGemini && cachedSettings.forceGeminiAnalysis;
    const finalResults = new Array(parsedItems.length);
    const toEscalate = [];

    for (let i = 0; i < parsedItems.length; i++) {
      if (isStopRequested) {
        finalResults[i] = null;
        continue;
      }
      const item = parsedItems[i];
      if (forceCloud) {
        if (cachedSettings.aiProvider === 'gemini') {
          item.base64Img = await compressCardImageToBase64(item.firstImg);
        }
        toEscalate.push({ idx: i, item, localFallback: { statusCode: '2', explanation: 'Нет ответа ИИ' } });
        continue;
      }
      const localRes = await analyzeCardLocallyWithOcr(item);

      if (localRes.decided && !localRes.needsGemini) {
        finalResults[i] = {
          statusCode: localRes.statusCode,
          explanation: localRes.explanation,
          source: localRes.source || (localRes.ocrText ? 'local+ocr' : 'local')
        };
      } else if (useGemini) {
        // Compress image ONLY when escalating to Gemini Vision (OpenRouter/Groq use text+OCR to save tokens!)
        if (cachedSettings.aiProvider === 'gemini') {
          item.base64Img = await compressCardImageToBase64(item.firstImg);
        }
        toEscalate.push({ idx: i, item, localFallback: localRes });
      } else {
        // Pure local mode (no Gemini key or localOnlyMode enabled)
        finalResults[i] = {
          statusCode: localRes.statusCode,
          explanation: localRes.explanation,
          source: localRes.source || (localRes.ocrText ? 'local+ocr' : 'local')
        };
      }
    }

    if (toEscalate.length > 0 && !isStopRequested) {
      const provider = cachedSettings.aiProvider || 'gemini';
      try {
        const aiItems = toEscalate.map((entry, idx) => ({
          ...entry.item,
          id: idx + 1,
          specs: entry.item.ocrText
            ? `${entry.item.specs} | OCR ОБЛОЖКИ: ${entry.item.ocrText}`.slice(0, 1500)
            : entry.item.specs
        }));
        const aiResults =
          provider === 'gemini'
            ? await analyzeBatchWithGemini(aiItems, apiKey)
            : await analyzeBatchWithOpenAICompat(aiItems, apiKey, provider);

        toEscalate.forEach((entry, idx) => {
          const gRes = aiResults[idx];
          finalResults[entry.idx] = gRes
            ? { ...gRes, source: provider }
            : {
                statusCode: entry.localFallback.statusCode,
                explanation: entry.localFallback.explanation,
                source: entry.localFallback.source || (entry.localFallback.ocrText ? 'local+ocr' : 'local')
              };
        });
      } catch (err) {
        // Graceful fallback to local verdict if AI provider fails (VPN / quota / offline)
        console.warn(`[AntiXeonWb] ${provider} fallback to local:`, err);
        toEscalate.forEach((entry) => {
          finalResults[entry.idx] = {
            statusCode: entry.localFallback.statusCode,
            explanation: `${entry.localFallback.explanation} (${provider} недоступен: ${err.message || 'ошибка сети'})`,
            source: entry.localFallback.source || (entry.localFallback.ocrText ? 'local+ocr' : 'local')
          };
        });
      }
    }

    return finalResults;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initFloatingPanel);
  } else {
    initFloatingPanel();
  }

  const intervalCheck = setInterval(() => {
    if (!document.getElementById('anti-scam-floating-panel')) {
      initFloatingPanel();
    }
    attachSelectionCircles();
  }, 1000);

  async function initFloatingPanel() {
    if (document.getElementById('anti-scam-floating-panel')) return;
    if (!document.body) return;

    const panel = document.createElement('div');
    panel.id = 'anti-scam-floating-panel';
    panel.className = 'anti-scam-floating-panel';

    const { apiKey } = await loadExtensionSettings();

    panel.innerHTML = `
      <div class="panel-header">
        <span class="panel-title">🛡️ AntiXeonWb</span>
        <span class="panel-close" id="anti-scam-panel-close">&times;</span>
      </div>
      <div class="panel-body">
        <p id="panel-status-text">Выберите способ сканирования карточек на странице:</p>
        <div id="panel-btn-container" class="panel-btn-group">
          <button id="anti-scam-start-btn" class="panel-btn">🚀 Сканировать 5 карточек</button>
          <button id="anti-scam-all-btn" class="panel-btn secondary">⚡ Проанализировать всё</button>
        </div>
        <button id="anti-scam-refresh-rates-btn" class="panel-btn secondary" style="margin-top: 6px; width: 100%;">🔄 Обновить курсы и цены железа</button>
        <p class="panel-disclaimer">⚠️ ИИ может ошибаться, прошу проверяйте сами, если не уверены!</p>
      </div>
    `;

    document.body.appendChild(panel);

    document.getElementById('anti-scam-panel-close')?.addEventListener('click', () => {
      panel.style.display = 'none';
      clearInterval(intervalCheck);
    });

    bindPanelButtons(apiKey);
    attachSelectionCircles();
  }

  function attachSelectionCircles() {
    const cards = getProductCardsOnPage();
    cards.forEach(card => {
      if (!card.querySelector('.anti-scam-select-circle')) {
        const computedPos = window.getComputedStyle(card).position;
        if (computedPos === 'static') {
          card.style.position = 'relative';
        }

        const circle = document.createElement('div');
        circle.className = 'anti-scam-select-circle';
        circle.title = 'Выбрать этот товар для индивидуальной проверки';
        circle._targetCard = card;

        circle.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          circle.classList.toggle('selected');
          updateSelectedButtonState();
        });

        card.appendChild(circle);
      }
    });
  }

  function updateSelectedButtonState() {
    const selectedCircles = document.querySelectorAll('.anti-scam-select-circle.selected');
    const count = selectedCircles.length;
    const btnContainer = document.getElementById('panel-btn-container');

    if (!btnContainer) return;

    let selectedBtn = document.getElementById('anti-scam-selected-btn');

    if (count > 0) {
      if (!selectedBtn) {
        selectedBtn = document.createElement('button');
        selectedBtn.id = 'anti-scam-selected-btn';
        selectedBtn.className = 'panel-btn accent';
        btnContainer.prepend(selectedBtn);
      }
      selectedBtn.innerText = `🎯 Проверить выбранные (${count})`;
      selectedBtn.onclick = () => processSelectedCards(selectedBtn, cachedApiKey);
    } else {
      if (selectedBtn) {
        selectedBtn.remove();
      }
    }
  }

  async function processSelectedCards(selectedBtn, apiKey) {
    await loadExtensionSettings();
    const effectiveKey = cachedApiKey || apiKey;
    const selectedCircles = Array.from(document.querySelectorAll('.anti-scam-select-circle.selected'));
    if (selectedCircles.length === 0) return;

    const cards = selectedCircles
      .map(circle => {
        if (circle._targetCard && circle._targetCard.innerText && circle._targetCard.innerText.trim().length > 10) {
          return circle._targetCard;
        }
        return circle.closest(
          'article.product-card, article[data-card-id], .product-card-list__item, [data-widget="tileGrid"] > div, [data-autotest-id="product-snippet"], [data-zone-name="productSnippet"], [data-auto="search-result-item"], article, .product-card'
        );
      })
      .filter(Boolean);

    selectedBtn.disabled = true;
    selectedBtn.innerText = `👁️ Сверка + OCR ${cards.length} шт...`;

    try {
      const parsedItems = await Promise.all(cards.map((card, index) => extractCardData(card, index)));
      let results;

      const provider = cachedSettings.aiProvider || 'gemini';
      const canUseVisionSingle = Boolean(effectiveKey) && !cachedSettings.localOnlyMode && (provider === 'gemini' || provider === 'openrouter');

      if (canUseVisionSingle) {
        results = await Promise.all(
          parsedItems.map(async (itemData) => {
            const [localRes, base64Img] = await Promise.all([
              analyzeCardLocallyWithOcr(itemData),
              compressCardImageToBase64(itemData.firstImg)
            ]);
            if (!cachedSettings.forceGeminiAnalysis && localRes.decided && localRes.statusCode === '1' && localRes.confidence >= 95) {
              return {
                statusCode: localRes.statusCode,
                explanation: localRes.explanation,
                source: localRes.source || 'local'
              };
            }
            const enrichedItem = {
              ...itemData,
              specs: `${itemData.specs}${localRes.ocrText ? ` | OCR ОБЛОЖКИ: ${localRes.ocrText}` : ''}`.slice(0, 2200)
            };
            try {
              const gRes =
                provider === 'gemini'
                  ? await analyzeSelectedWithGeminiVision(enrichedItem, base64Img, effectiveKey)
                  : await analyzeSingleWithOpenAICompat(enrichedItem, effectiveKey, provider, base64Img);
              return { ...gRes, source: provider };
            } catch (err) {
              return {
                statusCode: localRes.statusCode,
                explanation: `${localRes.explanation} (${provider} недоступен: ${err.message || 'ошибка сети'})`,
                source: localRes.source || 'local'
              };
            }
          })
        );
      } else {
        results = await analyzeItemsCascade(parsedItems, effectiveKey);
      }

      cards.forEach((cardElement, idx) => {
        const result = results[idx] || { statusCode: '2', explanation: 'Всё честно', source: 'local' };
        cardElement.dataset.antiScamAnalyzed = "true";
        injectBadgeOnCard(cardElement, result);
      });

      selectedCircles.forEach(circle => circle.classList.remove('selected'));
      updateSelectedButtonState();
      updateFilterButtonState();

      document.getElementById('panel-status-text').innerText = `✅ Выбранные ${cards.length} товаров проверены (ТТХ + Transformer + OCR)!`;
    } catch (err) {
      document.getElementById('panel-status-text').innerText = `Ошибка анализа: ${err.message || 'Запрос отклонен'}`;
      selectedBtn.disabled = false;
      updateSelectedButtonState();
      updateFilterButtonState();
    }
  }

  async function getImageBase64(imgElement) {
    if (!imgElement) return null;
    try {
      const src = imgElement.src || imgElement.currentSrc || imgElement.getAttribute('data-src') || '';
      if (!src) return null;

      if (imgElement.complete && imgElement.naturalWidth > 0) {
        const canvas = document.createElement('canvas');
        canvas.width = imgElement.naturalWidth;
        canvas.height = imgElement.naturalHeight;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(imgElement, 0, 0);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        if (dataUrl && dataUrl.includes(',')) {
          return dataUrl.split(',')[1];
        }
      }

      const res = await fetch(src);
      if (!res.ok) return null;
      const blob = await res.blob();
      return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          const base64 = reader.result && typeof reader.result === 'string' ? reader.result.split(',')[1] : null;
          resolve(base64);
        };
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
    } catch (e) {
      return null;
    }
  }

  async function analyzeSelectedWithGeminiVision(item, base64Image, apiKey) {
    const liveRates = await getLiveCurrencyRates();
    const prompt = `
Ты — строго критический эксперт по анти-скаму ПК и ноутбуков на маркетплейсах.
ПЕРЕД ТОБОЙ ИЗОБРАЖЕНИЕ ОБЛОЖКИ ТОВАРА И ЕГО ТЕКСТОВЫЕ ДАННЫЕ.

АКТУАЛЬНЫЕ КУРСЫ ВАЛЮТ: ${liveRates}

ВАЖНОЕ ПРАВИЛО ПО ВИДЕОКАРТАМ NVIDIA (2025-2026 ГОД):
* NVIDIA GeForce RTX 5090, RTX 5080, RTX 5070 Ti, RTX 5070, RTX 5060 Ti, RTX 5060, RTX 5050 — СУЩЕСТВУЮТ И ЯВЛЯЮТСЯ ОФИЦИАЛЬНЫМИ НАСТОЯЩИМИ ВИДЕОКАРТАМИ NVIDIA!
* СТРОЖАЙШИЙ ЗАПРЕТ: НИ В КОЕМ СЛУЧАЕ НЕ ПИШИ, ЧТО RTX 5060 ИЛИ RTX 5080 — ЭТО "НЕСУЩЕСТВУЮЩАЯ ВИДЕОКАРТА"! ЭТО РЕАЛЬНО СУЩЕСТВУЮЩИЕ НА РЫНКЕ МОДЕЛИ!

ВНИМАТЕЛЬНО ИЗУЧИ ИЗОБРАЖЕНИЕ КАРТОЧКИ (ТЕКСТ НА ПОСТЕРЕ И БАННЕРЕ):
1. Вчитайся во все надписи на картинке, особенно текст в скобках "(...)", мелкий шрифт и примечания!
2. Проверь адекватность цены (${item.price}) и соответствие железа.

ЧЕТЫРЕ ШКАЛЫ СТАТУСОВ (ОТВЕЧАЙ СТРОГО ЦИФРОЙ "1", "2", "3" ИЛИ "4"):
🔴 "1" — СКАМ / ОБМАН / ДЕМПИНГ: "i7 (аналог)", скрытый Xeon/LGA2011, подмена модели, фейк-ноутбук (RTX 5090 / 128ГБ за 25к ₽) или демпинг ниже 60% себестоимости.
🟢 "2" — ОПТИМАЛЬНАЯ СБОРКА: современное честное железо (включая честные современные офисные/бюджетные ноутбуки вроде Core 3 100U / i3-1215U / Ryzen 5) по адекватной рыночной цене.
🟡 "3" — ВЫСОКАЯ ЦЕНА / ОВЕРПРАЙС: железо современное и указано честно, НО цена заметно завышена от рынка (>25-30%).
🟣 "4" — УСТАРЕВШЕЕ ЖЕЛЕЗО: детали указаны честно (без обмана), но внутри старое или слабое устаревшее железо (Celeron N5095/J4125, Pentium, старые Core 2–9 поколений, RX 580/550, RX Vega, GTX 1050 Ti/960/750) по нормальной/бюджетной цене. ВАЖНО: если старое железо продаётся честно по нормальной цене — ставь СТРОГО "4" (Устаревшее железо), а НЕ "2" (оптимальная) и НЕ "1" (скам)!

ДАННЫЕ ТОВАРА:
Заголовок: ${item.title}
Цена: ${item.price}
Параметры: ${item.specs}

Верни отформатированный JSON строго вида (status ДОЛЖЕН строго соответствовать твоему выводу в reason!):
{ "status": "4", "reason": "Честный бюджетный ноутбук на устаревшем процессоре Celeron N5095 по нормальной цене для базовых задач." }
    `.trim();

    const parts = [{ text: prompt }];
    if (base64Image) {
      parts.push({
        inlineData: {
          mimeType: 'image/jpeg',
          data: base64Image
        }
      });
    }

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { responseMimeType: 'application/json' }
        })
      }
    );

    if (!response.ok) {
      const errData = await response.json();
      throw new Error(errData.error?.message || `HTTP error ${response.status}`);
    }

    const responseData = await response.json();
    const rawText = responseData.candidates[0].content.parts[0].text.trim();

    try {
      const parsed = extractJsonFromText(rawText) || {};
      const reason = parsed.reason || 'Всё честно';
      return {
        statusCode: reconcileStatusWithReason(parsed.status || '2', reason),
        explanation: reason
      };
    } catch (e) {
      return { statusCode: '2', explanation: 'Всё честно' };
    }
  }

  let isHonestFilterActive = false;

  function updateFilterButtonState() {
    const allCards = getProductCardsOnPage();
    const analyzedCards = allCards.filter(c => c.dataset.antiScamAnalyzed);
    const btnContainer = document.getElementById('panel-btn-container');

    if (!btnContainer) return;

    let filterBtn = document.getElementById('anti-scam-filter-btn');

    if (analyzedCards.length > 0) {
      if (!filterBtn) {
        filterBtn = document.createElement('button');
        filterBtn.id = 'anti-scam-filter-btn';
        filterBtn.className = 'panel-btn accent';
        filterBtn.style.marginTop = '6px';
        btnContainer.appendChild(filterBtn);
      }
      if (isHonestFilterActive) {
        filterBtn.innerText = '🔄 Показать все товары';
        filterBtn.className = 'panel-btn secondary';
      } else {
        filterBtn.innerText = '✨ Показать оптимальные сборки';
        filterBtn.className = 'panel-btn accent';
      }
      filterBtn.onclick = () => toggleHonestFilter(filterBtn);
    } else {
      if (filterBtn) {
        filterBtn.remove();
      }
    }
  }

  function toggleHonestFilter(filterBtn) {
    const allCards = getProductCardsOnPage();
    const analyzedCards = allCards.filter(c => c.dataset.antiScamAnalyzed);

    if (analyzedCards.length === 0) return;

    isHonestFilterActive = !isHonestFilterActive;

    if (isHonestFilterActive) {
      filterBtn.innerText = '🔄 Показать все товары';
      filterBtn.className = 'panel-btn secondary';

      const honestCards = [];
      const scamCards = [];

      analyzedCards.forEach(card => {
        const statusCode = card.dataset.antiScamStatus;
        if (statusCode === '2') {
          honestCards.push(card);
        } else {
          scamCards.push(card);
        }
      });

      honestCards.forEach((card, idx) => {
        card.classList.remove('anti-scam-card-hidden', 'anti-scam-card-fading', 'anti-scam-honest-card-settled');
        card.style.animationDelay = `${idx * 0.06}s`;
        card.classList.add('anti-scam-honest-card');
      });

      scamCards.forEach(card => {
        card.classList.add('anti-scam-card-fading');
      });

      setTimeout(() => {
        scamCards.forEach(card => {
          if (isHonestFilterActive) {
            card.classList.add('anti-scam-card-hidden');
          }
        });

        honestCards.forEach((card, idx) => {
          card.classList.remove('anti-scam-honest-card');
          void card.offsetWidth;
          card.style.animationDelay = `${idx * 0.07}s`;
          card.classList.add('anti-scam-honest-card-settled');
        });
      }, 500);

      document.getElementById('panel-status-text').innerText = `✨ Показано ${honestCards.length} оптимальных сборок. Сомнительные и завышенные скрыты.`;
    } else {
      filterBtn.innerText = '✨ Показать оптимальные сборки';
      filterBtn.className = 'panel-btn accent';

      analyzedCards.forEach(card => {
        card.style.animationDelay = '0s';
        card.classList.remove('anti-scam-honest-card', 'anti-scam-honest-card-settled', 'anti-scam-card-hidden', 'anti-scam-card-fading');
      });

      document.getElementById('panel-status-text').innerText = `Показаны все товары на странице.`;
    }
  }

  function bindPanelButtons(apiKey) {
    cachedApiKey = apiKey || cachedApiKey;
    const startBtn = document.getElementById('anti-scam-start-btn');
    const allBtn = document.getElementById('anti-scam-all-btn');
    const refreshBtn = document.getElementById('anti-scam-refresh-rates-btn');

    if (startBtn && allBtn) {
      startBtn.onclick = () => processBatch(startBtn, allBtn, cachedApiKey);
      allBtn.onclick = () => processAllBatches(startBtn, allBtn, cachedApiKey);
    }
    if (refreshBtn) {
      refreshBtn.onclick = async () => {
        cachedRatesString = null;
        const statusText = document.getElementById('panel-status-text');
        if (statusText) statusText.innerText = '🔄 Обновление курсов валют и цен железа...';
        await getLiveCurrencyRates();
        if (statusText) statusText.innerText = '✅ Курсы валют и базисы цен железа успешно обновлены!';
      };
    }
    updateSelectedButtonState();
    updateFilterButtonState();
  }

  async function processBatch(startBtn, allBtn, apiKey) {
    await loadExtensionSettings();
    const effectiveKey = cachedApiKey || apiKey;
    const allCards = getProductCardsOnPage();
    const unanalyzed = allCards.filter(c => !c.dataset.antiScamAnalyzed);

    if (unanalyzed.length === 0) {
      document.getElementById('panel-status-text').innerText = 'Все карточки на этой странице уже проанализированы!';
      return;
    }

    const currentChunk = unanalyzed.slice(0, 5);

    startBtn.disabled = true;
    allBtn.disabled = true;
    startBtn.innerText = `⏳ Сверка + OCR (${currentChunk.length} шт)...`;
    document.getElementById('panel-status-text').innerText = `Сканирование ${currentChunk.length} карточек (Fuzzy + ONNX OCR)...`;

    const parsedItems = await Promise.all(currentChunk.map((card, index) => extractCardData(card, index)));

    try {
      const results = await analyzeItemsCascade(parsedItems, effectiveKey);

      let localCount = 0;
      let geminiCount = 0;
      currentChunk.forEach((cardElement, idx) => {
        cardElement.dataset.antiScamAnalyzed = "true";
        const result = results[idx] || { statusCode: '2', explanation: 'Всё честно', source: 'local' };
        if (result.source === 'gemini') geminiCount++;
        else localCount++;
        injectBadgeOnCard(cardElement, result);
      });

      currentBatchOffset += currentChunk.length;
      document.getElementById('panel-status-text').innerText = `✅ Проверено ${currentChunk.length} шт. (Локально: ${localCount}, Gemini: ${geminiCount}). Всего на стр.: ${allCards.length}`;
      updateFilterButtonState();
    } catch (err) {
      document.getElementById('panel-status-text').innerText = `Ошибка: ${err.message || 'Запрос отклонен'}`;
    } finally {
      startBtn.disabled = false;
      allBtn.disabled = false;
      startBtn.innerText = '🚀 Сканировать 5 карточек';
    }
  }

  async function processAllBatches(startBtn, allBtn, apiKey) {
    await loadExtensionSettings();
    const effectiveKey = cachedApiKey || apiKey;
    isStopRequested = false;
    startBtn.disabled = true;

    allBtn.innerText = '⏹️ Остановить анализ';
    allBtn.className = 'panel-btn danger';
    allBtn.onclick = () => {
      isStopRequested = true;
      document.getElementById('panel-status-text').innerText = `Остановка авто-анализа...`;
    };

    const allCards = getProductCardsOnPage();
    const unanalyzed = allCards.filter(c => !c.dataset.antiScamAnalyzed);

    if (unanalyzed.length === 0) {
      document.getElementById('panel-status-text').innerText = 'Все карточки на этой странице уже проанализированы!';
      return;
    }

    const BATCH_SIZE = 5;
    const chunks = [];
    for (let i = 0; i < unanalyzed.length; i += BATCH_SIZE) {
      chunks.push(unanalyzed.slice(i, i + BATCH_SIZE));
    }

    document.getElementById('panel-status-text').innerText = `⚡ Анализ ${unanalyzed.length} карточек (Fuzzy + ONNX OCR, пачками по 5)...`;

    try {
      let totalDone = 0;
      let totalLocal = 0;
      let totalGemini = 0;

      for (const chunk of chunks) {
        if (isStopRequested) break;
        const parsedItems = await Promise.all(chunk.map((card, index) => extractCardData(card, index)));
        const results = await analyzeItemsCascade(parsedItems, effectiveKey);

        chunk.forEach((cardElement, idx) => {
          if (!results[idx]) return;
          cardElement.dataset.antiScamAnalyzed = "true";
          const result = results[idx];
          if (result.source === 'gemini') totalGemini++;
          else totalLocal++;
          injectBadgeOnCard(cardElement, result);
          totalDone++;
        });

        document.getElementById('panel-status-text').innerText = `⏳ Проверено ${totalDone}/${unanalyzed.length} (Локально: ${totalLocal}, Gemini: ${totalGemini})...`;
        updateFilterButtonState();
      }

      currentBatchOffset = totalDone;
      document.getElementById('panel-status-text').innerText = isStopRequested
        ? `⏹️ Остановлено. Проверено ${totalDone} шт. (Локально: ${totalLocal}, Gemini: ${totalGemini}).`
        : `✅ Все ${totalDone} карточек проверены! (Локально: ${totalLocal}, Gemini: ${totalGemini})`;
      updateFilterButtonState();
    } catch (err) {
      document.getElementById('panel-status-text').innerText = `Ошибка анализа: ${err.message || 'Запрос отклонен'}`;
    }

    const btnContainer = document.getElementById('panel-btn-container');
    if (btnContainer) {
      const unanalyzedCount = getProductCardsOnPage().filter(c => !c.dataset.antiScamAnalyzed).length;

      btnContainer.innerHTML = `
        <button id="anti-scam-start-btn" class="panel-btn">${unanalyzedCount > 0 ? `▶️ Продолжить? (Осталось: ${unanalyzedCount})` : '✅ Все проверено!'}</button>
        ${unanalyzedCount > 0 ? `<button id="anti-scam-all-btn" class="panel-btn secondary">⚡ Проанализировать всё</button>` : ''}
      `;

      if (unanalyzedCount === 0) {
        document.getElementById('anti-scam-start-btn').disabled = true;
      }

      bindPanelButtons(effectiveKey);
    }
  }

  let cachedRatesString = null;

  async function getLiveCurrencyRates() {
    if (cachedRatesString) return cachedRatesString;

    try {
      const response = await fetch('https://open.er-api.com/v6/latest/USD');
      if (!response.ok) throw new Error();
      const data = await response.json();
      const rub = Math.round(data.rates.RUB || 86);
      const kzt = Math.round(data.rates.KZT || 465);
      const byn = (data.rates.BYN || 3.04).toFixed(2);
      cachedRatesString = `1 USD = ~${rub} RUB, 1 USD = ~${kzt} KZT, 1 USD = ~${byn} BYN`;
    } catch (err) {
      cachedRatesString = `1 USD = ~86 RUB, 1 USD = ~465 KZT, 1 USD = ~3.04 BYN`;
    }

    return cachedRatesString;
  }

  async function compressCardImageToBase64(imgElement) {
    if (!imgElement) return null;
    try {
      const src = imgElement.src || imgElement.currentSrc || imgElement.getAttribute('data-src') || '';
      if (!src || src.startsWith('data:image/svg')) return null;

      if (imgElement.complete && imgElement.naturalWidth > 0) {
        const canvas = document.createElement('canvas');
        const MAX_SIZE = 360;
        let width = imgElement.naturalWidth;
        let height = imgElement.naturalHeight;
        if (width > height) {
          if (width > MAX_SIZE) {
            height = Math.round((height * MAX_SIZE) / width);
            width = MAX_SIZE;
          }
        } else {
          if (height > MAX_SIZE) {
            width = Math.round((width * MAX_SIZE) / height);
            height = MAX_SIZE;
          }
        }
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(imgElement, 0, 0, width, height);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.65);
        if (dataUrl && dataUrl.includes(',')) {
          return dataUrl.split(',')[1];
        }
      }

      const res = await fetch(src);
      if (!res.ok) return null;
      const blob = await res.blob();
      return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          if (!reader.result || typeof reader.result !== 'string') return resolve(null);
          const tempImg = new Image();
          tempImg.onload = () => {
            const canvas = document.createElement('canvas');
            const MAX_SIZE = 360;
            let width = tempImg.width || 360;
            let height = tempImg.height || 360;
            if (width > height) {
              if (width > MAX_SIZE) {
                height = Math.round((height * MAX_SIZE) / width);
                width = MAX_SIZE;
              }
            } else {
              if (height > MAX_SIZE) {
                width = Math.round((width * MAX_SIZE) / height);
                height = MAX_SIZE;
              }
            }
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(tempImg, 0, 0, width, height);
            const compressed = canvas.toDataURL('image/jpeg', 0.65);
            resolve(compressed && compressed.includes(',') ? compressed.split(',')[1] : null);
          };
          tempImg.onerror = () => resolve(null);
          tempImg.src = reader.result;
        };
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
    } catch (e) {
      return null;
    }
  }

  async function analyzeBatchWithGemini(items, apiKey) {
    const liveRates = await getLiveCurrencyRates();
    const parts = [];

    const systemPrompt = `
Ты — строго критический эксперт по анти-скаму, ценообразованию и реальной рыночной стоимости железа ПК на Wildberries, Ozon и Яндекс Маркете.
ПЕРЕД ТОБОЙ ${items.length} ТОВАРОВ. ДЛЯ КАЖДОГО ТОВАРА ПРЕДОСТАВЛЕН ТЕКСТ И ФОТО ОБЛОЖКИ-ПОСТЕРА.

АКТУАЛЬНАЯ БАЗА СОВРЕМЕННОГО ЖЕЛЕЗА И КУРСЫ ВАЛЮТ (2025-2026 ГОД):
${liveRates}

ОФИЦИАЛЬНО СУЩЕСТВУЮЩИЕ И ЛЕГИТИМНЫЕ ВИДЕОКАРТЫ NVIDIA (Архитектура Blackwell 2025-2026):
* NVIDIA GeForce RTX 5090, RTX 5080, RTX 5070 Ti, RTX 5070, RTX 5060 Ti, RTX 5060, RTX 5050 — СУЩЕСТВУЮТ И ЯВЛЯЮТСЯ ОФИЦИАЛЬНЫМИ НАСТОЯЩИМИ ВИДЕОКАРТАМИ NVIDIA!
* СТРОЖАЙШИЙ ЗАПРЕТ: НИ В КОЕМ СЛУЧАЕ НЕ ПИШИ, ЧТО RTX 5060 ИЛИ RTX 5080 — ЭТО "НЕСУЩЕСТВУЮЩАЯ ВИДЕОКАРТА"! ЭТО РЕАЛЬНО СУЩЕСТВУЮЩИЕ НА РЫНКЕ МОДЕЛИ!

ЧЕТЫРЕ ШКАЛЫ СТАТУСОВ (ОТВЕЧАЙ СТРОГО ЦИФРОЙ "1", "2", "3" ИЛИ "4"):

🔴 "status": "1" — 🚨 СКАМ / ОБМАН / МАРКЕТИНГОВАЯ УЛОВКА ИЛИ ДЕМПИНГ:
1. Текстовые уловки "i7 (аналог)", "Core i7 (аналог)", "i9 (аналог)", "эквивалент i7", "(Xeon E5...)", или под видом Core i7 продаётся старый серверный Xeon / Celeron / N95.
2. Полностью скрытая модель процессора (написано просто "Мощный ПК", без конкретной модели i5-12400F / Ryzen 5 5600).
3. АНОМАЛЬНО НИЗКАЯ ЦЕНА (ДЕМПИНГ-СКАМ): Если топовое или среднее современное железо (RTX 5080, RTX 5070, RTX 5060, Ryzen 7 9800X3D, i7-14700F) продаётся по аномально низкой цене, которая не покрывает даже 60% оптовой себестоимости деталей (например, RTX 5080 за 250k ₸ или RTX 5070 за 150k ₸) — ЭТО 100% 🔴 "status": "1" (🚨 Скам! Аномально низкая демпинговая цена / Риск подделки и подмены товара)!

🟢 "status": "2" — 🟢 ЧЕСТНОЕ ОПИСАНИЕ И АДЕКВАТНАЯ ЦЕНА (ОПТИМАЛЬНАЯ СБОРКА):
- Современные ПК (i5-12400F, i7-14700F, Ryzen 5 7500F, Ryzen 7 9800X3D + RTX 4060 / 5060 / 5070 / 5080) ИЛИ честные современные бюджетные/офисные ноутбуки (Intel Core 3 100U, i3-1215U, Ryzen 5 5500U/7520U) по адекватной рыночной цене.

🟡 "status": "3" — 🟡 ПРЕВЫШЕНИЕ ЦЕНЫ / ОВЕРПРАЙС:
- Современное железо указано честно, НО ЦЕНА СИЛЬНО ЗАВЫШЕНА ОТ РЫНКА (>25-30%).

🟣 "status": "4" — 🟣 УСТАРЕВШЕЕ ЖЕЛЕЗО:
- Детали указаны честно (без подмены и обмана), НО внутри старое или устаревшее слабое железо: Celeron N5095/J4125, Pentium, старые Core 2–9 поколений (2013–2019), видеокарты RX 580, RX 550, RX Vega, GTX 1050 Ti, GTX 960, GT 730.
- ВАЖНОЕ ПРАВИЛО: Если старое железо продаётся честно по нормальной/бюджетной цене — это СТРОГО "status": "4" (Устаревшее железо), а НЕ "2" (оптимальная сборка) и НЕ "1" (скам)!

ВАЖНО: Поле "status" ОБЯЗАНО строго совпадать со смыслом поля "reason"! Не путай ID товаров.
Верни отформатированный массив JSON строго такого вида:
[
  { "id": 1, "status": "2", "reason": "Всё честно: мощный ПК на i7-14700F и RTX 5060 за 770 068 ₸ — адекватная цена." }
]
    `.trim();

    parts.push({ text: systemPrompt });

    items.forEach((item) => {
      const itemText = `
--- ТОВАР ID ${item.id} ---
Текстовый заголовок: ${item.title || 'Без названия'}
Указанная цена: ${item.price || 'Не найдена'}
Теги картинок: ${item.imgTagsText || 'Нет тегов'}
Таблица характеристик и описание: ${item.specs || 'Не выделена'}
Ниже прикреплена обложка товара ID ${item.id}:
      `.trim();

      parts.push({ text: itemText });

      if (item.base64Img) {
        parts.push({
          inlineData: {
            mimeType: 'image/jpeg',
            data: item.base64Img
          }
        });
      }
    });

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: {
            responseMimeType: 'application/json'
          }
        })
      }
    );

    if (!response.ok) {
      const errData = await response.json();
      throw new Error(errData.error?.message || `HTTP error ${response.status}`);
    }

    const responseData = await response.json();
    const rawText = responseData.candidates[0].content.parts[0].text.trim();

    let parsedResults = [];
    try {
      parsedResults = JSON.parse(rawText);
    } catch (e) {
      console.warn('[AntiXeonWb] Ошибка парсинга JSON от Gemini:', rawText);
    }

    return items.map((item, idx) => {
      const found = parsedResults.find(r => Number(r.id) === Number(item.id)) || parsedResults[idx];
      const reason = found ? (found.reason || 'Всё честно') : 'Всё честно';
      return {
        statusCode: reconcileStatusWithReason(found ? found.status : '2', reason),
        explanation: reason
      };
    });
  }

  function getWbNmId(cardElement) {
    const attrId = cardElement.getAttribute('data-card-id') || 
                   cardElement.getAttribute('data-popup-nm-id') || 
                   cardElement.getAttribute('data-nm-id') ||
                   cardElement.dataset.cardId || 
                   cardElement.dataset.popupNmId;
    if (attrId && /^\d+$/.test(attrId)) return attrId;

    const elId = cardElement.id || '';
    const idMatch = elId.match(/\d+/);
    if (idMatch && idMatch[0].length >= 6) return idMatch[0];

    const link = cardElement.querySelector('a[href*="/catalog/"]');
    if (link && link.href) {
      const match = link.href.match(/\/catalog\/(\d+)/);
      if (match) return match[1];
    }
    return null;
  }

  function getBasketNum(nmId) {
    const vol = Math.floor(nmId / 100000);
    if (vol >= 0 && vol <= 143) return "01";
    if (vol >= 144 && vol <= 287) return "02";
    if (vol >= 288 && vol <= 431) return "03";
    if (vol >= 432 && vol <= 719) return "04";
    if (vol >= 720 && vol <= 1007) return "05";
    if (vol >= 1008 && vol <= 1061) return "06";
    if (vol >= 1062 && vol <= 1170) return "07";
    if (vol >= 1171 && vol <= 1341) return "08";
    if (vol >= 1342 && vol <= 1647) return "09";
    if (vol >= 1648 && vol <= 1827) return "10";
    if (vol >= 1828 && vol <= 2079) return "11";
    if (vol >= 2080 && vol <= 2331) return "12";
    if (vol >= 2332 && vol <= 2583) return "13";
    if (vol >= 2584 && vol <= 2835) return "14";
    if (vol >= 2836 && vol <= 3087) return "15";
    if (vol >= 3088 && vol <= 3339) return "16";
    if (vol >= 3340 && vol <= 3591) return "17";
    return "18";
  }

  async function fetchWbCardSpecs(nmId, imgEl) {
    const imgSrc = imgEl ? (imgEl.currentSrc || imgEl.src || imgEl.getAttribute('data-src') || '') : '';
    const urlsToTry = [];
    if (imgSrc && /wbbasket\.ru\/vol\d+\/part\d+\/\d+\/images\//i.test(imgSrc)) {
      urlsToTry.push(imgSrc.replace(/\/images\/.*$/i, '/info/ru/card.json'));
    }
    if (nmId) {
      const vol = Math.floor(nmId / 100000);
      const part = Math.floor(nmId / 1000);
      const basket = getBasketNum(nmId);
      const fallbackUrl = `https://basket-${basket}.wbbasket.ru/vol${vol}/part${part}/${nmId}/info/ru/card.json`;
      if (!urlsToTry.includes(fallbackUrl)) urlsToTry.push(fallbackUrl);
    }

    for (const cdnUrl of urlsToTry) {
      try {
        const cdnRes = await fetch(cdnUrl);
        if (!cdnRes.ok) continue;
        const cdnJson = await cdnRes.json();
        let cdnSpecs = [];
        if (cdnJson.options) {
          cdnJson.options.forEach(opt => cdnSpecs.push(`${opt.name}: ${opt.value}`));
        } else if (cdnJson.grouped_options) {
          cdnJson.grouped_options.forEach(g => {
            g.options?.forEach(opt => cdnSpecs.push(`${opt.name}: ${opt.value}`));
          });
        }
        return {
          title: cdnJson.imt_name || cdnJson.title || '',
          description: cdnJson.description || '',
          specsText: cdnSpecs.join('; ')
        };
      } catch (e) {}
    }
    return null;
  }

  async function extractCardData(cardElement, index) {
    const nmId = getWbNmId(cardElement);
    const firstImg = cardElement.querySelector('img');
    let wbDetail = null;
    if (window.location.hostname.includes('wildberries')) {
      wbDetail = await fetchWbCardSpecs(nmId, firstImg);
    }

    const brandText = cardElement.querySelector('.product-card__brand-name, .brand-name, .goods-card__brand')?.innerText.trim() || '';
    const nameText = cardElement.querySelector(
      '.product-card__name, .product-card__title, [data-widget="webProductHeading"], h1, a.product-card__link, .goods-card__title, [data-auto="snippet-title"], [data-zone-name="title"], h3, .product-card__link'
    )?.innerText.trim() || '';

    const innerText = (cardElement.innerText || '').replace(/\s+/g, ' ').trim();

    const imgTags = Array.from(cardElement.querySelectorAll('img, picture, svg'));
    const imgMetadata = imgTags.map(img => {
      const alt = img.getAttribute('alt') || '';
      const title = img.getAttribute('title') || '';
      const aria = img.getAttribute('aria-label') || '';
      const src = img.getAttribute('src') || img.getAttribute('data-src') || '';
      return `${alt} ${title} ${aria} ${src}`.trim();
    }).filter(Boolean).join(' ');

    const cardParams = Array.from(cardElement.querySelectorAll('.product-card__tip, .product-card__params-wrap, .product-params__table, .product-page__details, [data-widget="webCharacteristics"], .collapsible__content, [data-zone-name="specifications"], [data-auto="product-specifications"]'))
      .map(el => el.innerText.trim())
      .filter(Boolean)
      .join(' | ');

    const globalParams = Array.from(document.querySelectorAll('.popup-specifications, .product-params, .product-params__table, .product-page__details, [data-widget="webCharacteristics"], [data-zone-name="specifications"], [data-auto="product-specifications"], .collapsible__content'))
      .map(el => el.innerText.trim())
      .filter(Boolean)
      .join(' | ');

    const domSpecs = `${cardParams} | МОДАЛЬНЫЕ ТТХ: ${globalParams}`.trim();
    const wbApiSpecs = wbDetail ? `ОФИЦИАЛЬНАЯ ТАБЛИЦА WB (Артикул ${nmId}): ${wbDetail.specsText} | ОПИСАНИЕ: ${wbDetail.description}` : '';

    const extraParams = `${wbApiSpecs} | ${domSpecs}`.trim();

    let fullTitle = wbDetail?.title || `${brandText} ${nameText}`.trim();
    if (!fullTitle || fullTitle.length < 5) {
      fullTitle = innerText.slice(0, 200);
    }

    let priceText = '';
    const priceCandidates = cardElement.querySelectorAll(
      'ins.price__lower-price, .price__lower-price, .price-block__final-price, .price-block__wallet-price, .product-card__price, [data-widget="webPrice"], ins.lower-price, [data-auto="snippet-price-current"], [data-zone-name="price"], span[data-auto="main-price"], .price-block__price'
    );
    for (const el of priceCandidates) {
      const txt = (el.innerText || '').trim();
      if (txt && /\d/.test(txt) && !/(?:[×xх*]\s*\d+\s*мес|\/\s*мес|в\s*мес)/i.test(txt)) {
        priceText = txt;
        break;
      }
    }
    if (!priceText && typeof window.AntiXeonLocal?.extractBestPriceFromText === 'function') {
      priceText = window.AntiXeonLocal.extractBestPriceFromText(innerText);
    }

    const rawSpecs = `${wbDetail?.specsText || ''} ${domSpecs}`.trim();
    const rawDescription = `${wbDetail?.description || ''} ${wbDetail ? '' : innerText}`.trim();

    const combinedSpecs = `${imgMetadata} | ХАРАКТЕРИСТИКИ И ОПИСАНИЕ: ${extraParams} | ТЕКСТ: ${innerText}`.replace(/\s+/g, ' ').trim();

    return {
      id: index + 1,
      title: fullTitle.slice(0, 250),
      imgTagsText: imgMetadata.slice(0, 700),
      price: priceText || 'Не распознана',
      specs: combinedSpecs.slice(0, 1300),
      rawSpecs: rawSpecs.slice(0, 2500),
      rawDescription: rawDescription.slice(0, 2500),
      fullText: `${fullTitle} | Цена: ${priceText} | Данные: ${combinedSpecs}`.slice(0, 1900),
      firstImg,
      base64Img: null, // Compressed lazily ONLY if escalated to Gemini; OCR uses original full-res image!
      ocrText: ''
    };
  }

  function getProductCardsOnPage() {
    const host = window.location.hostname;
    const path = window.location.pathname;
    let rawCards = [];

    if (host.includes('wildberries')) {
      rawCards = Array.from(document.querySelectorAll('article.product-card, article[data-card-id]'));
      if (rawCards.length === 0) {
        rawCards = Array.from(document.querySelectorAll('.product-card-list__item, .product-card'));
      }
    } else if (host.includes('ozon')) {
      rawCards = Array.from(document.querySelectorAll('[data-widget="tileGrid"] > div, [data-widget="webProductFeed"] > div, .tile-root, [data-widget="megaPaginator"] > div'));
    } else if (host.includes('yandex') || path.includes('market')) {
      rawCards = Array.from(document.querySelectorAll('[data-autotest-id="product-snippet"], [data-zone-name="productSnippet"], [data-auto="search-result-item"], article[data-zone-name="snippet"]'));
    }

    if (rawCards.length === 0) {
      const singlePage = document.querySelector('.product-page, [data-widget="webProductHeading"], [data-zone-name="product-page"]')?.closest('div');
      if (singlePage) rawCards = [singlePage];
    }

    return Array.from(new Set(rawCards.filter(Boolean)));
  }

  function injectBadgeOnCard(cardElement, { statusCode, explanation, source }) {
    cardElement.dataset.antiScamStatus = String(statusCode);
    if (cardElement.querySelector('.anti-scam-badge-injected')) {
      return;
    }

    const sourceTag =
      source === 'gemini'
        ? 'Gemini AI'
        : source === 'openrouter'
          ? 'OpenRouter (Free)'
          : source === 'groq'
            ? 'Groq AI'
            : source === 'transformer+ocr'
              ? 'Локально: Transformer + ONNX OCR'
              : source === 'transformer'
                ? 'Локально: Transformer (20K)'
                : source === 'local+ocr'
                  ? 'Локально: Fuzzy + ONNX OCR'
                  : 'Локально: Fuzzy + ТТХ';

    let formattedExp = explanation || '';
    if (formattedExp.includes('скрыт') || formattedExp.includes('не указ') || formattedExp.includes('неполн') || formattedExp.includes('отсутству')) {
      if (!formattedExp.includes('Советую свериться')) {
        formattedExp += ' Советую свериться с карточкой и характеристиками самостоятельно.';
      }
    }
    formattedExp = `[${sourceTag}] ${formattedExp}`;

    const badgeContainer = document.createElement('div');
    badgeContainer.className = 'anti-scam-container anti-scam-badge-injected';

    if (statusCode === '1') {
      badgeContainer.innerHTML = `
        <div class="anti-scam-badge status-1 warning">
          <span>🔴 Сомнительное описание</span>
          <span class="info-icon" title="Нажмите для подробностей">❓</span>
        </div>
        <div class="anti-scam-tooltip">
          <h4><span>Справка о товаре</span><span class="close-btn">&times;</span></h4>
          <p>${escapeHtml(formattedExp)}</p>
        </div>
      `;
      setupTooltip(badgeContainer);
    } else if (statusCode === '3') {
      badgeContainer.innerHTML = `
        <div class="anti-scam-badge status-3 caution">
          <span>🟡 Высокая цена</span>
          <span class="info-icon" title="Нажмите для подробностей">❓</span>
        </div>
        <div class="anti-scam-tooltip">
          <h4><span>Справка о цене</span><span class="close-btn">&times;</span></h4>
          <p>${escapeHtml(formattedExp || 'Железо настоящее, но цена на этот ПК заметно выше рыночной.')}</p>
        </div>
      `;
      setupTooltip(badgeContainer);
    } else if (statusCode === '4') {
      badgeContainer.innerHTML = `
        <div class="anti-scam-badge status-4 obsolete">
          <span>🟣 Устаревшее железо</span>
          <span class="info-icon" title="Нажмите для подробностей">❓</span>
        </div>
        <div class="anti-scam-tooltip tooltip-status-4">
          <h4><span>Устаревшее железо</span><span class="close-btn">&times;</span></h4>
          <p>${escapeHtml(formattedExp || 'Характеристики честные, но в устройстве используются устаревшие комплектующие прошлых лет.')}</p>
        </div>
      `;
      setupTooltip(badgeContainer);
    } else {
      badgeContainer.innerHTML = `
        <div class="anti-scam-badge status-2 ok">
          <span>🟢 Оптимальная сборка</span>
          <span class="info-icon" title="Нажмите для подробностей">❓</span>
        </div>
        <div class="anti-scam-tooltip">
          <h4><span>Справка о сборке</span><span class="close-btn">&times;</span></h4>
          <p>${escapeHtml(formattedExp || 'Современные комплектующие с нормальным соотношением цены и качества.')}</p>
        </div>
      `;
      setupTooltip(badgeContainer);
    }

    cardElement.prepend(badgeContainer);
  }

  function setupTooltip(container) {
    const infoBtn = container.querySelector('.info-icon');
    const tooltip = container.querySelector('.anti-scam-tooltip');
    const closeBtn = container.querySelector('.close-btn');

    infoBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      tooltip.classList.toggle('visible');
    });

    closeBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      tooltip.classList.remove('visible');
    });
  }

  function escapeHtml(str) {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
})();
