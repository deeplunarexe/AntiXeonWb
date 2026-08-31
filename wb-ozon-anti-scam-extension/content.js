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

      document.getElementById('panel-status-text').innerText = `✅ Выбранные ${cards.length} товаров проверены по фото обложки и тексту!`;
    } catch (err) {
      document.getElementById('panel-status-text').innerText = `Ошибка анализа: ${err.message || 'Запрос отклонен'}`;
      selectedBtn.disabled = false;
      updateSelectedButtonState();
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

ВНИМАТЕЛЬНО ИЗУЧИ ИЗОБРАЖЕНИЕ КАРТОЧКИ (ТЕКСТ НА ПОСТЕРЕ И БАННЕРЕ):
1. ВНИМАТЕЛЬНО ВЧИТАЙСЯ ВО ВСЕ НАДПИСИ НА КАРТИНКЕ, ОСОБЕННО ТЕКСТ В СКОБКАХ "(...)", МЕЛКИЙ ШРИФТ ИЛИ ПРИМЕЧАНИЯ!
2. Если на картинке написано "Intel i7-9700", "Core i7", "i9", а рядом или в скобках написано "(Xeon E5-2673V3)", "(Xeon...)", "(аналог i7)" — ЭТО 100% 🔴 СТАТУС 1 (ОБМАН И ВВЕДЕНИЕ В ОШИБКУ)!
3. Причина должна быть: "Обман: на изображении обложки под видом Intel i7-9700 в скобках скрыт старый серверный Xeon E5-2673V3."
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

  function bindPanelButtons(apiKey) {
    cachedApiKey = apiKey;
    const startBtn = document.getElementById('anti-scam-start-btn');
    const allBtn = document.getElementById('anti-scam-all-btn');

    if (startBtn && allBtn && apiKey) {
      startBtn.onclick = () => processBatch(startBtn, allBtn, apiKey);
      allBtn.onclick = () => processAllBatches(startBtn, allBtn, apiKey);
    }
    updateSelectedButtonState();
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

    const BATCH_SIZE = 20;
    const chunks = [];
    for (let i = 0; i < unanalyzed.length; i += BATCH_SIZE) {
      chunks.push(unanalyzed.slice(i, i + BATCH_SIZE));
    }

    document.getElementById('panel-status-text').innerText = `⚡ Параллельный анализ ${unanalyzed.length} карточек (батчи по 20 штук)...`;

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

  async function analyzeBatchWithGemini(items, apiKey) {
    const liveRates = await getLiveCurrencyRates();

    const itemsFormatted = items
      .map(
        (item, i) => `--- ТОВАР ID ${item.id} ---
Текстовый заголовок: ${item.title || 'Без названия'}
Указанная цена: ${item.price || 'Не найдена'}
Теги картинок: ${item.imgTagsText || 'Нет тегов'}
Таблица характеристик: ${item.specs || 'Не выделена отдельной таблицей'}
Полный текст и описание: ${item.fullText || 'Не указан'}`
      )
      .join('\n\n');

    const prompt = `
Ты — строго критический эксперт по анти-скаму, ценообразованию и реальной рыночной стоимости железа ПК на Wildberries, Ozon и Яндекс Маркете.

АКТУАЛЬНАЯ БАЗА СОВРЕМЕННОГО ЖЕЛЕЗА И КУРСЫ ВАЛЮТ (2025-2026 ГОД):
${liveRates}
- ВИДЕОКАРТЫ NVIDIA RTX 50-СЕРИИ (Архитектура Blackwell) — СУЩЕСТВУЮТ И ЯВЛЯЮТСЯ ОФИЦИАЛЬНЫМ ФЛАГМАНСКИМ ПОКОЛЕНИЕМ NVIDIA 2025-2026 ГОДОВ:
  * RTX 5090, RTX 5080, RTX 5070 Ti, RTX 5070, RTX 5060 Ti, RTX 5060, RTX 5050 — это СУЩЕСТВУЮЩИЕ И ЛЕГИТИМНЫЕ современные видеокарты! Не считай их фейками!
  * RTX 40-серия (RTX 4090, 4080, 4070 Ti, 4070, 4060 Ti, 4060) и RTX 30-серия (3090, 3080, 3070, 3060) — также актуальные легитимные линейки.
- ПРОЦЕССОРЫ INTEL И AMD:
  * Intel Core Ultra 200 (Core Ultra 9 285K, Core Ultra 7 265K, Core Ultra 5 245K), Core 12-14 поколений (i9-14900K, i7-14700K, i5-14600K, i5-13400F, i5-12400F).
  * AMD Ryzen 9000 (Ryzen 9 9950X, Ryzen 7 9800X3D, Ryzen 5 9600X), Ryzen 7000 (Ryzen 7 7800X3D, 7600) и Ryzen 5000 (Ryzen 7 5700X3D, Ryzen 5 5600).

ОБЯЗАТЕЛЬНЫЙ АНАЛИЗ АДЕКВАТНОСТИ ЦЕНЫ (СВЕРКА С РЫНКОМ И ВАЛЮТОЙ):
Текущие курсы валют: ${liveRates}
Ориентируйся на РЕАЛЬНЫЕ рыночные цены готовых ПК (с учетом разумной наценки продавца 15-20%):

1. БЮДЖЕТНЫЕ ПК (Ryzen 5 5500 / 5600, i5-12400F, i5-14400F + RTX 3060, RTX 4060, RTX 5060, RTX 5060 Ti, RX 580):
   - Адекватная рыночная цена: 300,000 – 480,000 KZT (55,000 – 85,000 RUB / 600$ – 950$).
   - КРИТИЧЕСКИЙ ОВЕРПРАЙС: Если цена выше 550,000 KZT / 100,000 RUB -> ЭТО 🟡 СТАТУС 3 (ОБЯЗАТЕЛЬНО СТАВЬ 🟡 ЖЕЛТЫЙ STATUS 3!).
   - Пример из практики: ПК на Ryzen 5 5500 / i5-14400F + RTX 5060 / 5060 Ti за 700,000 – 770,000 KZT (130,000+ RUB) — это ОГРОМНЫЙ ОВЕРПРАЙС (+60% к рынку)! За это СТРОГО 🟡 STATUS 3!

2. СРЕДНИЙ И ВЫСОКИЙ СЕГМЕНТ (Ryzen 7 7700X, 7800X3D, i5-13600K, i7-13700F + RTX 4070, RTX 5070, RTX 4070 Super):
   - Адекватная рыночная цена: 650,000 – 900,000 KZT (120,000 – 165,000 RUB / 1300$ – 1800$).
   - КРИТИЧЕСКИЙ ОВЕРПРАЙС: Если цена за ПК с RTX 5070 / 4070 превышает 1,000,000 KZT / 190,000 RUB -> ЭТО 🟡 СТАТУС 3!
   - Пример из практики: ПК на Ryzen 7 7800X3D + RTX 5070 за 1,320,000 KZT (245,000 RUB) — это ДИКИЙ ОВЕРПРАЙС (+45% к реальной стоимости)! СТРОГО 🟡 STATUS 3!

3. ТОП / ФЛАГМАНЫ (Ryzen 9 9950X, Core Ultra 9 + RTX 5080, RTX 5090, RTX 4090):
   - Адекватная рыночная цена: 1,300,000 – 2,200,000 KZT (240,000 – 400,000 RUB).

СТРОГИЕ ПРАВИЛА ВЫБОРА СТАТУСА:

🔴 "status": "1" (КРАСНЫЙ — ОБМАН ИЛИ МАРКЕТИНГОВАЯ УЛОВКА):
1. КРИТИЧЕСКАЯ УЛОВКА С ТЕКСТОМ В СКОБКАХ "(...)" ИЛИ АНАЛОГАМИ:
   - ВНИМАТЕЛЬНО ИЗУЧАЙ ЛЮБОЙ ТЕКСТ В СКОБКАХ "(...)", КУРСИВЕ ИЛИ ВТОРОСТЕПЕННЫХ ПРИМЕЧАНИЯХ!
   - Продавцы часто пишут крупно "Intel i7-9700", "Core i7", "i9", а сразу в скобках или мелким шрифтом дописывают "(Xeon E5-2673V3)", "(Xeon E5 2680v4)", "(аналог i7)", "(эквивалент i7)".
   - ЕСЛИ В ТЕКСТЕ ИЛИ В СКОБКАХ РЯДОМ С "i7" / "i9" УКАЗАН ЛЮБОЙ XEON, CELERON ИЛИ N95 — ЭТО 100% 🔴 СТАТУС 1 (ОБМАН)!
   - В reason ОБЯЗАТЕЛЬНО пиши: "Обман: под видом Intel i7-9700 в скобках скрыт старый серверный Xeon E5-2673V3."
2. Поддельный i7/i9, серверный Xeon под видом Core i7 (включая скобки "(...)"), фейковый SSD, либо полное скрытие модели процессора.

🟡 "status": "3" (ЖЕЛТЫЙ — СИЛЬНЫЙ ОВЕРПРАЙС ИЛИ УСТАРЕВШЕЕ ЖЕЛЕЗО):
1. Железо указано честно, НО ЦЕНА ЗАВЫШЕНА БОЛЕЕ ЧЕМ НА 25-30% от нормального рынка!
2. В "reason" ОБЯЗАТЕЛЬНО пиши: "Оверпрайс: цена {указанная_цена} за {комплектующие} завышена. Реальная рыночная цена этого ПК около {ориентир_цены}."

🟢 "status": "2" (ЗЕЛЕНЫЙ — ЧЕСТНО И АДЕКВАТНАЯ ЦЕНА):
- Железо честное И ЦЕНА ПОЛНОСТЬЮ СООТВЕТСТВУЕТ РЕАЛЬНОМУ РЫНКУ (без завышения более 20%).

Проанализируй ${items.length} товаров ниже:

${itemsFormatted}

Верни отформатированный массив JSON строго такого вида:
[
  { "id": 1, "status": "1", "reason": "Обман: под видом Intel i7-9700 в скобках скрыт старый серверный Xeon E5-2673V3." },
  { "id": 2, "status": "2", "reason": "Всё честно: ПК на i5-12400F и RTX 4060 за 380 000 ₸ — адекватная цена." }
]
    `.trim();

    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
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

    const results = items.map((item, idx) => {
      const found = parsedResults.find(r => Number(r.id) === Number(item.id)) || parsedResults[idx];
      return {
        statusCode: found ? String(found.status) : '2',
        explanation: found ? (found.reason || 'Всё честно') : 'Всё честно'
      };
    });

    return results;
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

    const combinedSpecs = `${imgMetadata} | ХАРАКТЕРИСТИКИ И ОПИСАНИЕ: ${extraParams} | ТЕКСТ: ${innerText}`.replace(/\s+/g, ' ').trim();

    return {
      id: index + 1,
      title: fullTitle.slice(0, 250),
      imgTagsText: imgMetadata.slice(0, 700),
      price: priceText || 'Не распознана',
      specs: combinedSpecs.slice(0, 1200),
      fullText: `${fullTitle} | Цена: ${priceText} | Данные: ${combinedSpecs}`.slice(0, 1800)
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
        <div class="anti-scam-badge warning">
          <span>🔴 Риск: Завышение ТТХ</span>
          <span class="info-icon" title="Нажмите для подробностей">❓</span>
        </div>
        <div class="anti-scam-tooltip">
          <h4><span>Причина предупреждения</span><span class="close-btn">&times;</span></h4>
          <p>${escapeHtml(formattedExp)}</p>
        </div>
      `;
      setupTooltip(badgeContainer);
    } else if (statusCode === '3') {
      badgeContainer.innerHTML = `
        <div class="anti-scam-badge caution">
          <span>🟡 Устаревшее / Оверпрайс</span>
          <span class="info-icon" title="Нажмите для подробностей">❓</span>
        </div>
        <div class="anti-scam-tooltip">
          <h4><span>Справка о железе</span><span class="close-btn">&times;</span></h4>
          <p>${escapeHtml(formattedExp || 'Продавец честен, но железо старое. Советую подумать дважды.')}</p>
        </div>
      `;
      setupTooltip(badgeContainer);
    } else {
      badgeContainer.innerHTML = `
        <div class="anti-scam-badge ok">
          <span>🟢 Честное описание</span>
        </div>
      `;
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
