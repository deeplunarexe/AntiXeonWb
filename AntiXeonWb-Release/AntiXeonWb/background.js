/**
 * AntiXeonWb — MV3 Background Service Worker
 * 1. Manages Offscreen Document for local ONNX OCR & MicroCrossTransformer (20K ONNX).
 * 2. Provides DuckDuckGo live web search ("Heavy Artillery") for single-card Gemini price/hardware verification.
 */

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
let creatingOffscreenPromise = null;

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);

  if (chrome.runtime.getContexts) {
    const existingContexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    if (existingContexts.length > 0) {
      return;
    }
  }

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: ['BLOBS', 'DOM_PARSER'],
    justification: 'Run local ONNX PP-OCR and MicroCrossTransformer models in browser without blocking marketplace tabs.'
  });

  try {
    await creatingOffscreenPromise;
  } finally {
    creatingOffscreenPromise = null;
  }
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function searchDuckDuckGo(query) {
  if (!query || !query.trim()) return { ok: false, results: [], text: '' };
  try {
    const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query.trim())}`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'text/html'
      }
    });
    if (!res.ok) {
      return { ok: false, results: [], text: '', error: `HTTP ${res.status}` };
    }
    const html = await res.text();

    // Extract titles and snippets from DDG HTML results
    const titles = [];
    const snippets = [];
    let m;

    const titleRe = /class="result__a"[^>]*>([\s\S]*?)<\/a>/gi;
    while ((m = titleRe.exec(html)) !== null && titles.length < 6) {
      const clean = decodeHtmlEntities(m[1]);
      if (clean) titles.push(clean);
    }

    const snippetRe = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
    while ((m = snippetRe.exec(html)) !== null && snippets.length < 6) {
      const clean = decodeHtmlEntities(m[1]);
      if (clean) snippets.push(clean);
    }

    const results = [];
    const count = Math.min(5, Math.max(titles.length, snippets.length));
    for (let i = 0; i < count; i++) {
      results.push({
        title: titles[i] || '',
        snippet: snippets[i] || ''
      });
    }

    const formatted = results
      .map((r, idx) => `${idx + 1}. ${r.title}${r.snippet ? ` — ${r.snippet}` : ''}`)
      .join('\n');

    return { ok: results.length > 0, results, text: formatted };
  } catch (err) {
    return { ok: false, results: [], text: '', error: err?.message || String(err) };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === 'RUN_ONNX_OCR') {
    (async () => {
      try {
        await ensureOffscreenDocument();
        const ocrResponse = await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'OFFSCREEN_RUN_OCR',
          imageUrl: message.imageUrl,
          dataUrl: message.dataUrl
        });
        sendResponse(ocrResponse || { ok: false, error: 'Empty OCR response' });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'RUN_TRANSFORMER') {
    (async () => {
      try {
        await ensureOffscreenDocument();
        const res = await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'OFFSCREEN_RUN_TRANSFORMER',
          tokenIds: message.tokenIds,
          segmentIds: message.segmentIds
        });
        sendResponse(res || { ok: false, error: 'Empty transformer response' });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'DDG_SEARCH') {
    searchDuckDuckGo(message.query)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, results: [], text: '', error: err?.message || String(err) }));
    return true;
  }

  if (message.type === 'OCR_WARMUP') {
    (async () => {
      try {
        await ensureOffscreenDocument();
        const res = await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'OFFSCREEN_WARMUP'
        });
        sendResponse(res || { ok: false });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'OCR_STATUS') {
    (async () => {
      try {
        await ensureOffscreenDocument();
        const res = await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'OFFSCREEN_STATUS'
        });
        sendResponse(res || { ready: false });
      } catch (err) {
        sendResponse({ ready: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  return false;
});
