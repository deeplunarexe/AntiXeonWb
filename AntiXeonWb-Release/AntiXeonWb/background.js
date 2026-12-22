/**
 * AntiXeonWb — MV3 Background Service Worker
 * Manages Offscreen Document for local ONNX OCR & MicroCrossTransformer (20K ONNX).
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
