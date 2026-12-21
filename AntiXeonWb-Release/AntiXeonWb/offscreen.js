/**
 * AntiXeonWb — Offscreen ONNX OCR Engine (PP-OCRv4 Det + PP-OCRv3 Cyrillic Rec)
 * Runs 100% inside the browser using onnxruntime-web (WASM SIMD).
 * Models are cached permanently in Cache Storage after first download.
 */

(function () {
  'use strict';

  const MODEL_CACHE_NAME = 'antixeon-onnx-models-v1';
  const MODELS = {
    det: {
      localPath: 'models/ch_PP-OCRv4_det.onnx',
      remoteUrl: 'https://huggingface.co/deepghs/paddleocr/resolve/main/det/ch_PP-OCRv4_det/model.onnx'
    },
    rec: {
      localPath: 'models/cyrillic_PP-OCRv3_rec.onnx',
      remoteUrl: 'https://huggingface.co/deepghs/paddleocr/resolve/main/rec/cyrillic_PP-OCRv3_rec/model.onnx'
    },
    dict: {
      localPath: 'models/cyrillic_dict.txt'
    }
  };

  let detSession = null;
  let recSession = null;
  let verdictSession = null;
  let verdictInitPromise = null;
  let charDict = null;
  let initPromise = null;
  let initStatus = 'idle'; // idle | loading | ready | error
  let lastInitError = '';

  // Sequential queue so WASM sessions never run concurrently
  let ocrQueue = Promise.resolve();
  let verdictQueue = Promise.resolve();

  function configureOrt() {
    if (typeof ort === 'undefined') {
      throw new Error('onnxruntime-web (ort) is not loaded');
    }
    ort.env.wasm.wasmPaths = chrome.runtime.getURL('lib/');
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;
  }

  async function loadModelBuffer(modelSpec) {
    // 1. Try local bundled model first (for offline builds)
    try {
      const localUrl = chrome.runtime.getURL(modelSpec.localPath);
      const localRes = await fetch(localUrl);
      if (localRes.ok) {
        const buf = await localRes.arrayBuffer();
        if (buf.byteLength > 100000) {
          return new Uint8Array(buf);
        }
      }
    } catch (_) {
      // Not bundled locally, proceed to Cache Storage / remote download
    }

    // 2. Check Cache Storage
    const cache = await caches.open(MODEL_CACHE_NAME);
    const cachedRes = await cache.match(modelSpec.remoteUrl);
    if (cachedRes && cachedRes.ok) {
      return new Uint8Array(await cachedRes.arrayBuffer());
    }

    // 3. Download once and cache permanently
    const remoteRes = await fetch(modelSpec.remoteUrl);
    if (!remoteRes.ok) {
      throw new Error(`Failed to download ONNX model (${remoteRes.status}): ${modelSpec.remoteUrl}`);
    }
    const cloneForCache = remoteRes.clone();
    await cache.put(modelSpec.remoteUrl, cloneForCache);
    return new Uint8Array(await remoteRes.arrayBuffer());
  }

  async function loadCharDict() {
    const dictUrl = chrome.runtime.getURL(MODELS.dict.localPath);
    const res = await fetch(dictUrl);
    if (!res.ok) {
      throw new Error(`Failed to load Cyrillic dictionary: ${res.status}`);
    }
    const text = await res.text();
    // Preserve leading space line if present; split by newline
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    // Remove only a trailing empty line caused by final \n
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    return lines;
  }

  async function ensureModelsLoaded() {
    if (detSession && recSession && charDict) return;
    if (initPromise) return initPromise;

    initStatus = 'loading';
    initPromise = (async () => {
      try {
        configureOrt();
        const [detBuf, recBuf, dict] = await Promise.all([
          loadModelBuffer(MODELS.det),
          loadModelBuffer(MODELS.rec),
          loadCharDict()
        ]);

        const sessionOpts = {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all'
        };

        detSession = await ort.InferenceSession.create(detBuf, sessionOpts);
        recSession = await ort.InferenceSession.create(recBuf, sessionOpts);
        charDict = dict;
        initStatus = 'ready';
        lastInitError = '';
      } catch (err) {
        initStatus = 'error';
        lastInitError = err?.message || String(err);
        initPromise = null;
        throw err;
      }
    })();

    return initPromise;
  }

  async function loadImageBitmapFromSource(imageUrl, dataUrl) {
    let blob = null;
    if (imageUrl) {
      try {
        const res = await fetch(imageUrl, { credentials: 'omit' });
        if (res.ok) {
          blob = await res.blob();
        }
      } catch (_) {}
    }
    if (!blob && dataUrl) {
      const res = await fetch(dataUrl);
      if (res.ok) {
        blob = await res.blob();
      }
    }
    if (!blob) {
      throw new Error('Unable to load original image for OCR');
    }
    return createImageBitmap(blob);
  }

  // ---- PP-OCRv4 Detection ----

  function preprocessForDetection(bitmap) {
    const MAX_SIDE = 960;
    let targetW = bitmap.width;
    let targetH = bitmap.height;

    const maxDim = Math.max(targetW, targetH);
    if (maxDim > MAX_SIDE) {
      const ratio = MAX_SIDE / maxDim;
      targetW = Math.round(targetW * ratio);
      targetH = Math.round(targetH * ratio);
    }

    // Pad/round to multiples of 32
    targetW = Math.max(32, Math.round(targetW / 32) * 32);
    targetH = Math.max(32, Math.round(targetH / 32) * 32);

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    const imgData = ctx.getImageData(0, 0, targetW, targetH).data;

    const hw = targetW * targetH;
    const floatData = new Float32Array(3 * hw);
    const mean = [0.485, 0.456, 0.406];
    const std = [0.229, 0.224, 0.225];

    for (let i = 0; i < hw; i++) {
      const p = i * 4;
      const r = imgData[p] / 255.0;
      const g = imgData[p + 1] / 255.0;
      const b = imgData[p + 2] / 255.0;
      // PaddleOCR DBNet expects BGR order (or normalized CHW)
      floatData[i] = (b - mean[0]) / std[0];
      floatData[hw + i] = (g - mean[1]) / std[1];
      floatData[2 * hw + i] = (r - mean[2]) / std[2];
    }

    return {
      tensor: new ort.Tensor('float32', floatData, [1, 3, targetH, targetW]),
      detW: targetW,
      detH: targetH,
      scaleX: bitmap.width / targetW,
      scaleY: bitmap.height / targetH
    };
  }

  /**
   * Fast connected-components bounding box extractor on DBNet probability map.
   */
  function extractTextBoxes(probData, detW, detH, scaleX, scaleY, origW, origH) {
    const THRESH = 0.30;
    const BOX_SCORE_THRESH = 0.48;
    const size = detW * detH;
    const visited = new Uint8Array(size);
    const boxes = [];

    const stack = new Int32Array(size);

    for (let y = 0; y < detH; y++) {
      const rowOffset = y * detW;
      for (let x = 0; x < detW; x++) {
        const idx = rowOffset + x;
        if (visited[idx] || probData[idx] < THRESH) continue;

        let sp = 0;
        stack[sp++] = idx;
        visited[idx] = 1;

        let minX = x, maxX = x, minY = y, maxY = y;
        let area = 0;
        let scoreSum = 0;

        while (sp > 0) {
          const cur = stack[--sp];
          const cy = (cur / detW) | 0;
          const cx = cur - cy * detW;

          area++;
          scoreSum += probData[cur];
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          // 4-connected neighbors
          if (cx > 0) {
            const n = cur - 1;
            if (!visited[n] && probData[n] >= THRESH) { visited[n] = 1; stack[sp++] = n; }
          }
          if (cx + 1 < detW) {
            const n = cur + 1;
            if (!visited[n] && probData[n] >= THRESH) { visited[n] = 1; stack[sp++] = n; }
          }
          if (cy > 0) {
            const n = cur - detW;
            if (!visited[n] && probData[n] >= THRESH) { visited[n] = 1; stack[sp++] = n; }
          }
          if (cy + 1 < detH) {
            const n = cur + detW;
            if (!visited[n] && probData[n] >= THRESH) { visited[n] = 1; stack[sp++] = n; }
          }
        }

        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;
        if (area < 12 || bw < 6 || bh < 4) continue;

        const meanScore = scoreSum / area;
        if (meanScore < BOX_SCORE_THRESH) continue;

        // DBNet unclip expansion (generous horizontal pad so edges of stylized titles aren't clipped)
        const padX = Math.max(6, Math.round(bh * 0.65));
        const padY = Math.max(3, Math.round(bh * 0.35));

        const x1 = Math.max(0, Math.floor((minX - padX) * scaleX));
        const y1 = Math.max(0, Math.floor((minY - padY) * scaleY));
        const x2 = Math.min(origW, Math.ceil((maxX + 1 + padX) * scaleX));
        const y2 = Math.min(origH, Math.ceil((maxY + 1 + padY) * scaleY));

        if (x2 - x1 >= 8 && y2 - y1 >= 6) {
          boxes.push({ x1, y1, x2, y2, score: meanScore });
        }
      }
    }

    // Sort top-to-bottom, left-to-right
    boxes.sort((a, b) => {
      if (Math.abs(a.y1 - b.y1) > 14) return a.y1 - b.y1;
      return a.x1 - b.x1;
    });

    // Limit to top 24 text regions for faster latency on dense posters
    return boxes.slice(0, 24);
  }

  // ---- PP-OCRv3 Cyrillic Recognition ----

  function preprocessCropForRec(bitmap, box) {
    const REC_H = 48;
    const MAX_REC_W = 640;

    const cropW = box.x2 - box.x1;
    const cropH = box.y2 - box.y1;
    let recW = Math.max(16, Math.round((cropW / cropH) * REC_H));
    if (recW > MAX_REC_W) recW = MAX_REC_W;
    // Align width to multiple of 4
    recW = Math.ceil(recW / 4) * 4;

    const canvas = document.createElement('canvas');
    canvas.width = recW;
    canvas.height = REC_H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, recW, REC_H);
    ctx.drawImage(bitmap, box.x1, box.y1, cropW, cropH, 0, 0, recW, REC_H);

    const imgData = ctx.getImageData(0, 0, recW, REC_H).data;
    const hw = recW * REC_H;
    const floatData = new Float32Array(3 * hw);

    for (let i = 0; i < hw; i++) {
      const p = i * 4;
      // PaddleOCR rec normalization: (pixel / 255 - 0.5) / 0.5 in BGR order
      floatData[i] = (imgData[p + 2] / 255.0 - 0.5) / 0.5;
      floatData[hw + i] = (imgData[p + 1] / 255.0 - 0.5) / 0.5;
      floatData[2 * hw + i] = (imgData[p] / 255.0 - 0.5) / 0.5;
    }

    return new ort.Tensor('float32', floatData, [1, 3, REC_H, recW]);
  }

  function decodeCTC(outputTensor, dict) {
    const data = outputTensor.data;
    const dims = outputTensor.dims; // [1, timeSteps, numClasses]
    const timeSteps = dims[1];
    const numClasses = dims[2];

    let text = '';
    let prevIdx = 0;
    let confSum = 0;
    let charCount = 0;

    for (let t = 0; t < timeSteps; t++) {
      const offset = t * numClasses;
      let maxIdx = 0;
      let maxVal = data[offset];
      for (let c = 1; c < numClasses; c++) {
        const v = data[offset + c];
        if (v > maxVal) {
          maxVal = v;
          maxIdx = c;
        }
      }

      if (maxIdx !== 0 && maxIdx !== prevIdx) {
        const dictIdx = maxIdx - 1;
        if (dictIdx >= 0 && dictIdx < dict.length) {
          text += dict[dictIdx];
          confSum += maxVal;
          charCount++;
        } else if (dictIdx === dict.length) {
          text += ' ';
        }
      }
      prevIdx = maxIdx;
    }

    return {
      text: text.trim(),
      confidence: charCount > 0 ? confSum / charCount : 0
    };
  }

  async function runOcrInternal(imageUrl, dataUrl) {
    const t0 = performance.now();
    await ensureModelsLoaded();

    const bitmap = await loadImageBitmapFromSource(imageUrl, dataUrl);
    try {
      // 1. Text detection
      const detPrep = preprocessForDetection(bitmap);
      const detInputName = detSession.inputNames[0];
      const detOutputName = detSession.outputNames[0];
      const detResults = await detSession.run({ [detInputName]: detPrep.tensor });
      const probMap = detResults[detOutputName].data;

      const boxes = extractTextBoxes(
        probMap,
        detPrep.detW,
        detPrep.detH,
        detPrep.scaleX,
        detPrep.scaleY,
        bitmap.width,
        bitmap.height
      );

      // 2. Text recognition on original full-res crops
      const recInputName = recSession.inputNames[0];
      const recOutputName = recSession.outputNames[0];
      const lines = [];

      for (const box of boxes) {
        const recTensor = preprocessCropForRec(bitmap, box);
        const recResults = await recSession.run({ [recInputName]: recTensor });
        const decoded = decodeCTC(recResults[recOutputName], charDict);
        if (decoded.text && decoded.text.length >= 2) {
          lines.push(decoded.text);
        }
      }

      return {
        ok: true,
        text: lines.join(' | '),
        lines,
        boxCount: boxes.length,
        elapsedMs: Math.round(performance.now() - t0)
      };
    } finally {
      bitmap.close();
    }
  }

  function enqueueOcr(imageUrl, dataUrl) {
    const task = ocrQueue.then(() => runOcrInternal(imageUrl, dataUrl));
    // Keep queue alive even if one image fails
    ocrQueue = task.catch(() => {});
    return task;
  }

  async function ensureVerdictModelLoaded() {
    if (verdictSession) return;
    if (verdictInitPromise) return verdictInitPromise;

    verdictInitPromise = (async () => {
      try {
        configureOrt();
        const url = chrome.runtime.getURL('models/verdict_transformer.onnx');
        const res = await fetch(url);
        if (!res.ok) {
          throw new Error(`Failed to load verdict_transformer.onnx (${res.status})`);
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        verdictSession = await ort.InferenceSession.create(buf, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all'
        });
      } catch (err) {
        verdictInitPromise = null;
        throw err;
      }
    })();

    return verdictInitPromise;
  }

  async function runTransformerInternal(tokenIds, segmentIds) {
    const t0 = performance.now();
    await ensureVerdictModelLoaded();

    const seqLen = tokenIds.length;
    const tArr = new BigInt64Array(seqLen);
    const sArr = new BigInt64Array(seqLen);
    for (let i = 0; i < seqLen; i++) {
      tArr[i] = BigInt(tokenIds[i] || 0);
      sArr[i] = BigInt(segmentIds[i] || 0);
    }

    const tokenTensor = new ort.Tensor('int64', tArr, [1, seqLen]);
    const segTensor = new ort.Tensor('int64', sArr, [1, seqLen]);

    const outputs = await verdictSession.run({
      token_ids: tokenTensor,
      segment_ids: segTensor
    });

    const outName = verdictSession.outputNames[0];
    const logits = Array.from(outputs[outName].data);

    // Softmax
    const maxLogit = Math.max(...logits);
    const exps = logits.map((v) => Math.exp(v - maxLogit));
    const sumExp = exps.reduce((a, b) => a + b, 0);
    const probs = exps.map((e) => e / sumExp);

    // Model class mapping: 0=SCAM -> '1', 1=HONEST -> '2', 2=OVERPRICE -> '3', 3=OBSOLETE -> '4'
    let bestIdx = 0;
    for (let i = 1; i < probs.length; i++) {
      if (probs[i] > probs[bestIdx]) bestIdx = i;
    }
    const statusMap = ['1', '2', '3', '4'];

    return {
      ok: true,
      predClass: bestIdx,
      statusCode: statusMap[bestIdx] || '2',
      confidence: Math.round(probs[bestIdx] * 100),
      probs: {
        scam: Math.round((probs[0] || 0) * 100),
        honest: Math.round((probs[1] || 0) * 100),
        overprice: Math.round((probs[2] || 0) * 100),
        obsolete: Math.round((probs[3] || 0) * 100)
      },
      elapsedMs: Math.round(performance.now() - t0)
    };
  }

  function enqueueTransformer(tokenIds, segmentIds) {
    const task = verdictQueue.then(() => runTransformerInternal(tokenIds, segmentIds));
    verdictQueue = task.catch(() => {});
    return task;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== 'offscreen') return false;

    if (message.type === 'OFFSCREEN_RUN_TRANSFORMER') {
      enqueueTransformer(message.tokenIds, message.segmentIds)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;
    }

    if (message.type === 'OFFSCREEN_RUN_OCR') {
      enqueueOcr(message.imageUrl, message.dataUrl)
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, text: '', error: err?.message || String(err) }));
      return true;
    }

    if (message.type === 'OFFSCREEN_WARMUP') {
      ensureModelsLoaded()
        .then(() => sendResponse({ ok: true, status: initStatus }))
        .catch((err) => sendResponse({ ok: false, status: initStatus, error: err?.message || String(err) }));
      return true;
    }

    if (message.type === 'OFFSCREEN_STATUS') {
      sendResponse({ ready: initStatus === 'ready', status: initStatus, error: lastInitError });
      return false;
    }

    return false;
  });
})();
