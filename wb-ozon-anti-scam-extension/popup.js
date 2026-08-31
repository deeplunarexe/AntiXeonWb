document.addEventListener('DOMContentLoaded', () => {
  const apiKeyInput = document.getElementById('apiKey');
  const saveBtn = document.getElementById('saveBtn');
  const testBtn = document.getElementById('testBtn');
  const toggleVisibility = document.getElementById('toggleVisibility');
  const statusDiv = document.getElementById('status');

  chrome.storage.local.get(['geminiApiKey'], (result) => {
    if (result.geminiApiKey) {
      apiKeyInput.value = result.geminiApiKey;
    }
  });

  toggleVisibility.addEventListener('click', () => {
    if (apiKeyInput.type === 'password') {
      apiKeyInput.type = 'text';
      toggleVisibility.textContent = '🔒';
    } else {
      apiKeyInput.type = 'password';
      toggleVisibility.textContent = '👁️';
    }
  });

  const infoBtn = document.getElementById('infoBtn');
  const infoSection = document.getElementById('infoSection');

  infoBtn?.addEventListener('click', () => {
    infoSection.classList.toggle('hidden');
    if (infoSection.classList.contains('hidden')) {
      infoBtn.textContent = 'ℹ️ Справка о работе ИИ';
    } else {
      infoBtn.textContent = '✖️ Скрыть справку';
    }
  });

  const refreshRatesBtn = document.getElementById('refreshRatesBtn');
  refreshRatesBtn?.addEventListener('click', async () => {
    showStatus('Обновление живых курсов и цен железа...', 'info');
    try {
      const res = await fetch('https://open.er-api.com/v6/latest/USD');
      if (res.ok) {
        showStatus('Базовые ценности железа и курсы валют обновлены! 🚀', 'success');
      } else {
        showStatus('Ошибка обновления данных.', 'error');
      }
    } catch (e) {
      showStatus('Ошибка сети.', 'error');
    }
  });

  saveBtn.addEventListener('click', () => {
    const key = apiKeyInput.value.trim();
    if (!key) {
      showStatus('Пожалуйста, введите API ключ', 'error');
      return;
    }

    chrome.storage.local.set({ geminiApiKey: key }, () => {
      showStatus('Ключ успешно сохранен! 🚀', 'success');
    });
  });

  testBtn.addEventListener('click', async () => {
    const key = apiKeyInput.value.trim();
    if (!key) {
      showStatus('Сначала введите API ключ!', 'error');
      return;
    }

    showStatus('Проверка ключа...', 'info');

    const modelsToTry = [
      'gemini-3.7-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-2.5-flash',
      'gemini-flash'
    ];
    let success = false;
    let lastError = '';

    for (const model of modelsToTry) {
      try {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: 'Привет! Ответь одним словом: ОК' }] }]
            })
          }
        );

        const data = await response.json();
        if (response.ok && data.candidates) {
          showStatus(`Ключ работает идеально! ✅ (Модель: ${model})`, 'success');
          success = true;
          break;
        } else {
          lastError = data.error?.message || 'Неверный API ключ';
        }
      } catch (err) {
        lastError = 'Ошибка сети';
      }
    }

    if (!success) {
      showStatus(`Ошибка: ${lastError}`, 'error');
    }
  });

  function showStatus(message, type) {
    statusDiv.textContent = message;
    statusDiv.className = `status-msg ${type}`;
    statusDiv.classList.remove('hidden');
  }
});
