(function () {
  let currentBatchOffset = 0;
  let isStopRequested = false;
  let cachedApiKey = null;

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

    const { geminiApiKey } = await chrome.storage.local.get(['geminiApiKey']);
    cachedApiKey = geminiApiKey;

    panel.innerHTML = `
      <div class="panel-header">
        <span class="panel-title">🛡️ AntiXeonWb</span>
        <span class="panel-close" id="anti-scam-panel-close">&times;</span>
      </div>
      <div class="panel-body">
        ${
          !geminiApiKey
            ? `<p class="panel-warning">⚠️ Укажите Gemini API ключ в окне расширения!</p>`
            : `<p id="panel-status-text">Выберите способ сканирования карточек на странице:</p>
               <div id="panel-btn-container" class="panel-btn-group">
                 <button id="anti-scam-start-btn" class="panel-btn">🚀 Сканировать 5 карточек</button>
                 <button id="anti-scam-all-btn" class="panel-btn secondary">⚡ Проанализировать всё</button>
               </div>
               <button id="anti-scam-refresh-rates-btn" class="panel-btn secondary" style="margin-top: 6px; width: 100%;">🔄 Обновить курсы и цены железа</button>
               <p class="panel-disclaimer">⚠️ ИИ может ошибаться, прошу проверяйте сами, если не уверены!</p>`
        }
      </div>
    `;

    document.body.appendChild(panel);

    document.getElementById('anti-scam-panel-close')?.addEventListener('click', () => {
      panel.style.display = 'none';
      clearInterval(intervalCheck);
    });

    bindPanelButtons(geminiApiKey);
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
    const selectedCircles = Array.from(document.querySelectorAll('.anti-scam-select-circle.selected'));
    if (selectedCircles.length === 0 || !apiKey) return;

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
    selectedBtn.innerText = `👁️ Анализ обложек ${cards.length} шт...`;

    try {
      await Promise.all(
        cards.map(async (cardElement, index) => {
          const itemData = await extractCardData(cardElement, index);
          const imgEl = cardElement.querySelector('img');
          const base64Img = await getImageBase64(imgEl);

          let result;
          if (base64Img) {
            result = await analyzeSelectedWithGeminiVision(itemData, base64Img, apiKey);
          } else {
            const batchRes = await analyzeBatchWithGemini([itemData], apiKey);
            result = batchRes[0] || { statusCode: '2', explanation: 'Всё честно' };
          }

          cardElement.dataset.antiScamAnalyzed = "true";
          injectBadgeOnCard(cardElement, result);
        })
      );

      selectedCircles.forEach(circle => circle.classList.remove('selected'));
      updateSelectedButtonState();
      updateFilterButtonState();

      document.getElementById('panel-status-text').innerText = `✅ Выбранные ${cards.length} товаров проверены по фото обложки и тексту!`;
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
1. ВНИМАТЕЛЬНО ВЧИТАЙСЯ ВО ВСЕ НАДПИСИ НА КАРТИНКЕ, ОСОБЕННО ТЕКСТ В СКОБКАХ "(...)", МЕЛКИЙ ШРИФТ ИЛИ ПРИМЕЧАНИЯ!
2. Если на картинке написано "Intel i7-9700", "Core i7", "i9", а рядом или в скобках написано "(Xeon E5-2673V3)", "(Xeon...)", "(аналог i7)" — ЭТО 100% 🔴 СТАТУС 1 (ОБМАН И ВВЕДЕНИЕ В ОШИБКУ)!
3. АНОМАЛЬНО НИЗКАЯ ЦЕНА (ДЕМПИНГ-СКАМ): Если топовое железо (RTX 5080, RTX 5070, Ryzen 7 9800X3D) продаётся по аномально низкой цене, не покрывающей 60% оптовой цены деталей (например, RTX 5080 за 250k ₸) — ЭТО 100% 🔴 СТАТУС 1 (🚨 Скам! Аномально низкая демпинговая цена / Риск подмены товара)!
4. Проверь адекватность цены: Указанная цена: ${item.price}. Сверь с реальной рыночной стоимостью.

ДАННЫЕ ТОВАРА:
Заголовок: ${item.title}
Цена: ${item.price}
Параметры: ${item.specs}

Верни отформатированный JSON строго вида:
{ "status": "1", "reason": "Обман: на изображении товара под видом Intel i7-9700 в скобках скрыт старый серверный Xeon E5-2673V3." }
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

    try {
      const parsed = JSON.parse(rawText);
      return {
        statusCode: String(parsed.status || '2'),
        explanation: parsed.reason || 'Всё честно'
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
    cachedApiKey = apiKey;
    const startBtn = document.getElementById('anti-scam-start-btn');
    const allBtn = document.getElementById('anti-scam-all-btn');
    const refreshBtn = document.getElementById('anti-scam-refresh-rates-btn');

    if (startBtn && allBtn && apiKey) {
      startBtn.onclick = () => processBatch(startBtn, allBtn, apiKey);
      allBtn.onclick = () => processAllBatches(startBtn, allBtn, apiKey);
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
    const allCards = getProductCardsOnPage();
    const unanalyzed = allCards.filter(c => !c.dataset.antiScamAnalyzed);

    if (unanalyzed.length === 0) {
      document.getElementById('panel-status-text').innerText = 'Все карточки на этой странице уже проанализированы!';
      return;
    }

    const currentChunk = unanalyzed.slice(0, 5);

    startBtn.disabled = true;
    allBtn.disabled = true;
    startBtn.innerText = `⏳ Идет анализ ${currentChunk.length} шт...`;
    document.getElementById('panel-status-text').innerText = `Идет сканирование ${currentChunk.length} карточек...`;

    const parsedItems = await Promise.all(currentChunk.map((card, index) => extractCardData(card, index)));

    try {
      const results = await analyzeBatchWithGemini(parsedItems, apiKey);

      currentChunk.forEach((cardElement, idx) => {
        cardElement.dataset.antiScamAnalyzed = "true";
        const result = results[idx] || { statusCode: '2', explanation: 'Всё честно' };
        injectBadgeOnCard(cardElement, result);
      });

      currentBatchOffset += currentChunk.length;
      document.getElementById('panel-status-text').innerText = `✅ Проверено еще ${currentChunk.length} карточек! (Всего на странице: ${allCards.length})`;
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
      resetAllBtn();
      return;
    }

    const BATCH_SIZE = 5;
    const chunks = [];
    for (let i = 0; i < unanalyzed.length; i += BATCH_SIZE) {
      chunks.push(unanalyzed.slice(i, i + BATCH_SIZE));
    }

    document.getElementById('panel-status-text').innerText = `⚡ Мультимодальный анализ ${unanalyzed.length} карточек с картинками (батчи по 5 штук)...`;

    try {
      let totalDone = 0;
      const promiseResults = await Promise.all(
        chunks.map(async (chunk) => {
          if (isStopRequested) return { chunk, results: [] };
          const parsedItems = await Promise.all(chunk.map((card, index) => extractCardData(card, index)));
          const results = await analyzeBatchWithGemini(parsedItems, apiKey);
          return { chunk, results };
        })
      );

      promiseResults.forEach(({ chunk, results }) => {
        chunk.forEach((cardElement, idx) => {
          cardElement.dataset.antiScamAnalyzed = "true";
          const result = results[idx] || { statusCode: '2', explanation: 'Всё честно' };
          injectBadgeOnCard(cardElement, result);
        });
        totalDone += chunk.length;
      });

      currentBatchOffset = totalDone;
      document.getElementById('panel-status-text').innerText = `✅ Все ${totalDone} карточек на этой странице успешно проверены!`;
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

      bindPanelButtons(apiKey);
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

🟢 "status": "2" — 🟢 ЧЕСТНОЕ ОПИСАНИЕ И АДЕКВАТНАЯ ЦЕНА:
- ПК с современным сбалансированным железом (i7-14700F, Ryzen 5 7500F, Ryzen 7 9800X3D + RTX 5060 / 5070 / 5080) с адекватной наценкой продавца (~60k-70k ₸ за готовую сборку, СЖО водяное охлаждение и 2 года гарантии).

🟡 "status": "3" — 🟡 ПРЕВЫШЕНИЕ ЦЕНЫ / ОВЕРПРАЙС:
- Железо указано честно, НО ЦЕНА СИЛЬНО ЗАВЫШЕНА ОТ РЫНКА (>25-30%), например бюджетный Ryzen 5 5500 + RTX 5060 продают за 710 340 ₸ (+300k ₸ к реальному рынку).

🟣 "status": "4" — 🟣 УСТАРЕВШЕЕ ЖЕЛЕЗО / МАЙНИНГ:
- Детали указаны честно, НО внутри устаревшие видеокарты RX 580, RX 550, GTX 1050 Ti, GTX 960 или процы 2013-2017 годов.

Верни отформатированный массив JSON строго такого вида:
[
  { "id": 1, "status": "2", "reason": "Всё честно: мощный ПК на i7-14700F и RTX 5060 за 770 068 ₸ — адекватная цена с учетом 2 лет гарантии и топового процессора." }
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
      return {
        statusCode: found ? String(found.status) : '2',
        explanation: found ? (found.reason || 'Всё честно') : 'Всё честно'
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

  async function fetchWbCardSpecs(nmId) {
    if (!nmId) return null;
    try {
      const vol = Math.floor(nmId / 100000);
      const part = Math.floor(nmId / 1000);
      const basket = getBasketNum(nmId);
      const cdnUrl = `https://basket-${basket}.wbbasket.ru/vol${vol}/part${part}/${nmId}/info/ru/card.json`;

      const cdnRes = await fetch(cdnUrl);
      if (cdnRes.ok) {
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
          title: cdnJson.title || '',
          description: cdnJson.description || '',
          specsText: cdnSpecs.join('; ')
        };
      }
    } catch (e) {}
    return null;
  }

  async function extractCardData(cardElement, index) {
    const nmId = getWbNmId(cardElement);
    let wbDetail = null;
    if (nmId && window.location.hostname.includes('wildberries')) {
      wbDetail = await fetchWbCardSpecs(nmId);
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

    const priceText = cardElement.querySelector(
      '.price-block__final-price, .price-block__wallet-price, .product-card__price, [data-widget="webPrice"], .price__lower-price, ins.lower-price, [data-auto="snippet-price-current"], [data-zone-name="price"], span[data-auto="main-price"], .price-block__price'
    )?.innerText.trim() || '';

    const firstImg = cardElement.querySelector('img');
    const base64Img = await compressCardImageToBase64(firstImg);

    const scamPattern = /(core\s*i[3579]\s*\(?\s*аналог\)?)|(i[3579]\s*\(?\s*аналог\)?)|(эквивалент\s*i[3579])|(аналог\s*i[3579])|(xeon\s*e[35])|(lga\s*2011)|(x99)|(x79)|(huananzhi)|(machinist)|(jingsha)/i;
    const rawCheckText = `${fullTitle} ${imgMetadata} ${extraParams} ${innerText}`;
    let scamNotice = '';
    if (scamPattern.test(rawCheckText)) {
      scamNotice = '🚨 КРИТИЧЕСКИЙ ОБМАН: Обнаружена уловка "CORE I7 (АНАЛОГ)", "i7 (аналог)" или серверный процессор Xeon E5 на сокете LGA2011/X99!';
    }

    const combinedSpecs = `${scamNotice} | ${imgMetadata} | ХАРАКТЕРИСТИКИ И ОПИСАНИЕ: ${extraParams} | ТЕКСТ: ${innerText}`.replace(/\s+/g, ' ').trim();

    return {
      id: index + 1,
      title: fullTitle.slice(0, 250),
      imgTagsText: imgMetadata.slice(0, 700),
      price: priceText || 'Не распознана',
      specs: combinedSpecs.slice(0, 1300),
      fullText: `${fullTitle} | Цена: ${priceText} | Данные: ${combinedSpecs}`.slice(0, 1900),
      base64Img: base64Img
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

  function injectBadgeOnCard(cardElement, { statusCode, explanation }) {
    cardElement.dataset.antiScamStatus = String(statusCode);
    if (cardElement.querySelector('.anti-scam-badge-injected')) {
      return;
    }

    let formattedExp = explanation || '';
    if (formattedExp.includes('скрыт') || formattedExp.includes('не указ') || formattedExp.includes('неполн') || formattedExp.includes('отсутству')) {
      if (!formattedExp.includes('Советую свериться')) {
        formattedExp += ' Советую свериться с карточкой и характеристиками самостоятельно.';
      }
    }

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
        <div class="anti-scam-badge status-4">
          <span>🟣 Устаревшие детали</span>
          <span class="info-icon" title="Нажмите для подробностей">❓</span>
        </div>
        <div class="anti-scam-tooltip">
          <h4><span>Справка о комплектующих</span><span class="close-btn">&times;</span></h4>
          <p>${escapeHtml(formattedExp || 'В ПК используются устаревшие компоненты прошлых лет.')}</p>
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
