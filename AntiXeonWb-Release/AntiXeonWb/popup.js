document.addEventListener('DOMContentLoaded', () => {
  const apiKeyInput = document.getElementById('apiKey');
  const saveBtn = document.getElementById('saveBtn');
  const testBtn = document.getElementById('testBtn');
  const toggleVisibility = document.getElementById('toggleVisibility');
  const statusDiv = document.getElementById('status');

  const enableTransformerCb = document.getElementById('enableTransformer');
  const enableOnnxOcrCb = document.getElementById('enableOnnxOcr');
  const localOnlyModeCb = document.getElementById('localOnlyMode');
  const forceGeminiAnalysisCb = document.getElementById('forceGeminiAnalysis');
  const geminiAnalysisRow = document.getElementById('geminiAnalysisRow');
  const isRfUserCb = document.getElementById('isRfUser');
  const rfNotice = document.getElementById('rfNotice');
  const providerTabs = Array.from(document.querySelectorAll('.provider-tab'));
  const warmupOcrBtn = document.getElementById('warmupOcrBtn');
  const refreshRatesBtn = document.getElementById('refreshRatesBtn');
  const infoBtn = document.getElementById('infoBtn');
  const infoSection = document.getElementById('infoSection');

  const guideMap = {
    gemini: document.getElementById('guideGemini'),
    openrouter: document.getElementById('guideOpenRouter'),
    groq: document.getElementById('guideGroq')
  };

  const PROVIDER_META = {
    gemini: { storageKey: 'geminiApiKey', placeholder: 'AIzaSy... (необязательно)', label: 'Gemini' },
    openrouter: { storageKey: 'openrouterApiKey', placeholder: 'sk-or-v1-... (OpenRouter Free)', label: 'OpenRouter' },
    groq: { storageKey: 'groqApiKey', placeholder: 'gsk_... (Groq API Key)', label: 'Groq' }
  };

  let currentProvider = 'gemini';
  let storedKeys = { geminiApiKey: '', openrouterApiKey: '', groqApiKey: '' };

  function renderProviderUI(provider) {
    currentProvider = provider;
    const meta = PROVIDER_META[provider] || PROVIDER_META.gemini;

    providerTabs.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.provider === provider);
    });

    apiKeyInput.placeholder = meta.placeholder;
    apiKeyInput.value = storedKeys[meta.storageKey] || '';

    Object.entries(guideMap).forEach(([key, el]) => {
      if (!el) return;
      el.classList.toggle('hidden', key !== provider);
    });

    geminiAnalysisRow?.classList.toggle('hidden', provider !== 'gemini');
  }

  function renderRfState(isRf) {
    rfNotice?.classList.toggle('hidden', !isRf);
    providerTabs.forEach((btn) => {
      const p = btn.dataset.provider;
      const isRec = isRf && p === 'openrouter';
      btn.classList.toggle('recommended', isRec);
      const badge = btn.querySelector('.rec-badge');
      if (badge) badge.classList.toggle('hidden', !isRec);
    });
  }

  chrome.storage.local.get(
    [
      'aiProvider',
      'geminiApiKey',
      'openrouterApiKey',
      'groqApiKey',
      'enableTransformer',
      'enableOnnxOcr',
      'localOnlyMode',
      'forceGeminiAnalysis',
      'isRfUser'
    ],
    (result) => {
      storedKeys = {
        geminiApiKey: result.geminiApiKey || '',
        openrouterApiKey: result.openrouterApiKey || '',
        groqApiKey: result.groqApiKey || ''
      };
      const isRf = Boolean(result.isRfUser);
      if (isRfUserCb) isRfUserCb.checked = isRf;
      renderRfState(isRf);

      renderProviderUI(result.aiProvider || 'gemini');

      if (enableTransformerCb) {
        enableTransformerCb.checked = result.enableTransformer !== undefined ? Boolean(result.enableTransformer) : true;
      }
      if (enableOnnxOcrCb) {
        enableOnnxOcrCb.checked = result.enableOnnxOcr !== undefined ? Boolean(result.enableOnnxOcr) : true;
      }
      if (localOnlyModeCb) {
        localOnlyModeCb.checked = Boolean(result.localOnlyMode);
      }
      if (forceGeminiAnalysisCb) {
        forceGeminiAnalysisCb.checked = Boolean(result.forceGeminiAnalysis);
      }
    }
  );

  providerTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.provider;
      chrome.storage.local.set({ aiProvider: next }, () => {
        renderProviderUI(next);
        showStatus(`Выбран провайдер: ${PROVIDER_META[next].label}`, 'info');
      });
    });
  });

  isRfUserCb?.addEventListener('change', () => {
    const isRf = isRfUserCb.checked;
    chrome.storage.local.set({ isRfUser: isRf }, () => {
      renderRfState(isRf);
      if (isRf && currentProvider === 'gemini' && !storedKeys.geminiApiKey) {
        chrome.storage.local.set({ aiProvider: 'openrouter' });
        renderProviderUI('openrouter');
        showStatus('Для РФ автоматически выбран OpenRouter (работает без VPN) 🇷🇺', 'info');
      }
    });
  });

  enableTransformerCb?.addEventListener('change', () => {
    chrome.storage.local.set({ enableTransformer: enableTransformerCb.checked }, () => {
      showStatus(
        enableTransformerCb.checked ? 'MicroCrossTransformer (20K ONNX) включён ⚡' : 'Трансформер отключён (только правила)',
        'info'
      );
    });
  });

  enableOnnxOcrCb?.addEventListener('change', () => {
    chrome.storage.local.set({ enableOnnxOcr: enableOnnxOcrCb.checked }, () => {
      showStatus(
        enableOnnxOcrCb.checked ? 'ONNX OCR оригиналов обложек включён 🧠' : 'ONNX OCR отключён (только текст/ТТХ)',
        'info'
      );
    });
  });

  localOnlyModeCb?.addEventListener('change', () => {
    chrome.storage.local.set({ localOnlyMode: localOnlyModeCb.checked }, () => {
      showStatus(
        localOnlyModeCb.checked ? 'Включён полностью локальный режим 🔒' : 'Включён гибридный режим (Локально + Облако)',
        'info'
      );
    });
  });

  forceGeminiAnalysisCb?.addEventListener('change', () => {
    chrome.storage.local.set({ forceGeminiAnalysis: forceGeminiAnalysisCb.checked }, () => {
      showStatus(
        forceGeminiAnalysisCb.checked
          ? 'Включён прямой анализ всех карточек через Gemini ✨'
          : 'Возвращён гибридный режим (Локалка → Gemini для спорных)',
        'info'
      );
    });
  });

  warmupOcrBtn?.addEventListener('click', async () => {
    warmupOcrBtn.disabled = true;
    showStatus('Загрузка и кэширование ONNX OCR моделей (~14 МБ)...', 'info');
    try {
      const res = await chrome.runtime.sendMessage({ type: 'OCR_WARMUP' });
      if (res && res.ok) {
        showStatus('ONNX OCR модели загружены и закэшированы! ✅', 'success');
      } else {
        showStatus(`Ошибка ONNX OCR: ${res?.error || 'не удалось загрузить модели'}`, 'error');
      }
    } catch (err) {
      showStatus(`Ошибка ONNX OCR: ${err?.message || 'нет связи с фоновым процессом'}`, 'error');
    } finally {
      warmupOcrBtn.disabled = false;
    }
  });

  toggleVisibility?.addEventListener('click', () => {
    if (apiKeyInput.type === 'password') {
      apiKeyInput.type = 'text';
      toggleVisibility.textContent = '🔒';
    } else {
      apiKeyInput.type = 'password';
      toggleVisibility.textContent = '👁️';
    }
  });

  infoBtn?.addEventListener('click', () => {
    infoSection.classList.toggle('hidden');
    infoBtn.textContent = infoSection.classList.contains('hidden') ? 'ℹ️ Справка' : '✖️ Скрыть';
  });

  refreshRatesBtn?.addEventListener('click', async () => {
    showStatus('Обновление живых курсов валют...', 'info');
    try {
      const res = await fetch('https://open.er-api.com/v6/latest/RUB');
      if (res.ok) {
        const data = await res.json();
        if (data && data.rates) {
          chrome.storage.local.set({
            fxRatesPerRub: {
              RUB: 1,
              KZT: data.rates.KZT || 5.4,
              BYN: data.rates.BYN || 0.035,
              UZS: data.rates.UZS || 145,
              AMD: data.rates.AMD || 4.3,
              KGS: data.rates.KGS || 0.98,
              USD: data.rates.USD || 0.011,
              EUR: data.rates.EUR || 0.010
            },
            fxRatesTs: Date.now()
          });
        }
        showStatus('Живые курсы валют (RUB/KZT/BYN/UZS/USD) обновлены! 🚀', 'success');
      } else {
        showStatus('Ошибка обновления курсов.', 'error');
      }
    } catch (e) {
      showStatus('Ошибка сети.', 'error');
    }
  });

  saveBtn?.addEventListener('click', () => {
    const key = apiKeyInput.value.trim();
    const meta = PROVIDER_META[currentProvider];
    storedKeys[meta.storageKey] = key;

    if (!key) {
      chrome.storage.local.remove([meta.storageKey], () => {
        showStatus(`Ключ ${meta.label} очищен — работает локальный режим.`, 'info');
      });
      return;
    }

    chrome.storage.local.set({ [meta.storageKey]: key, aiProvider: currentProvider }, () => {
      showStatus(`Ключ ${meta.label} успешно сохранён! 🚀`, 'success');
    });
  });

  testBtn?.addEventListener('click', async () => {
    const key = apiKeyInput.value.trim();
    const meta = PROVIDER_META[currentProvider];
    if (!key) {
      showStatus(`Сначала введите API ключ ${meta.label}!`, 'error');
      return;
    }

    showStatus(`Проверка ключа ${meta.label}...`, 'info');

    if (currentProvider === 'gemini') {
      const modelsToTry = ['gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash', 'gemini-flash'];
      let success = false;
      let lastError = '';
      for (const model of modelsToTry) {
        try {
          const response = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ contents: [{ parts: [{ text: 'Ответь одним словом: ОК' }] }] })
            }
          );
          const data = await response.json();
          if (response.ok && data.candidates) {
            showStatus(`Gemini работает! ✅ (${model})`, 'success');
            success = true;
            break;
          }
          lastError = data.error?.message || `HTTP ${response.status}`;
        } catch (_) {
          lastError = 'Ошибка сети (в РФ нужен VPN для Gemini)';
        }
      }
      if (!success) showStatus(`Ошибка Gemini: ${lastError}`, 'error');
      return;
    }

    // OpenRouter or Groq (OpenAI-compatible)
    const isGroq = currentProvider === 'groq';
    const endpoint = isGroq
      ? 'https://api.groq.com/openai/v1/chat/completions'
      : 'https://openrouter.ai/api/v1/chat/completions';
    const models = isGroq
      ? ['llama-3.1-8b-instant', 'llama-3.3-70b-versatile']
      : ['openrouter/free', 'meta-llama/llama-3.3-70b-instruct:free', 'google/gemma-3-27b-it:free'];

    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`
    };
    if (!isGroq) {
      headers['HTTP-Referer'] = 'https://github.com/AntiXeonWb';
      headers['X-Title'] = 'AntiXeonWb';
    }

    let ok = false;
    let lastErr = '';
    for (const model of models) {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model,
            max_tokens: 16,
            messages: [{ role: 'user', content: 'Ответь одним словом: ОК' }]
          })
        });
        const data = await res.json();
        if (res.ok && data?.choices?.[0]?.message?.content) {
          showStatus(`${meta.label} работает отлично! ✅ (${model})`, 'success');
          ok = true;
          break;
        }
        lastErr = data?.error?.message || `HTTP ${res.status}`;
      } catch (_) {
        lastErr = 'Ошибка сети';
      }
    }
    if (!ok) showStatus(`Ошибка ${meta.label}: ${lastErr}`, 'error');
  });

  function showStatus(message, type) {
    statusDiv.textContent = message;
    statusDiv.className = `status-msg ${type}`;
    statusDiv.classList.remove('hidden');
  }
});
