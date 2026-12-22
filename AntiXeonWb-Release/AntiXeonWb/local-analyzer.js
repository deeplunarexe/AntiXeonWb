/**
 * AntiXeonWb — Local Fuzzy + Regex + Cross-Check Analyzer (100% browser JS)
 *
 * Compares 3 independent sources for each product card:
 *   1. Title (заголовок)
 *   2. Specs & Description (характеристики + описание / WB card.json)
 *   3. Cover Image OCR text (ONNX PP-OCR)
 *
 * Uses homoglyph normalization, RapidFuzz-style partialRatio/tokenSetRatio,
 * hardware entity extraction, and cross-source conflict detection.
 */

(function (root) {
  'use strict';

  // Map Cyrillic lookalikes to Latin for hardware token normalization
  const CYR_TO_LAT = {
    'а': 'a', 'в': 'b', 'с': 'c', 'е': 'e', 'н': 'h', 'і': 'i', 'ї': 'i',
    'к': 'k', 'м': 'm', 'о': 'o', 'р': 'p', 'т': 't', 'у': 'y', 'х': 'x'
  };

  // Map Latin / digit lookalikes to Cyrillic for Russian phrase fuzzy matching (helps with OCR noise)
  const LAT_TO_CYR = {
    'a': 'а', 'b': 'в', 'c': 'с', 'e': 'е', 'h': 'н', 'k': 'к', 'm': 'м',
    'o': 'о', '0': 'о', 'p': 'р', 't': 'т', 'x': 'х', 'y': 'у', '3': 'з', '6': 'б'
  };

  function normalizeForHardware(text) {
    if (!text) return '';
    let s = String(text).toLowerCase();
    // Replace Cyrillic homoglyphs only when adjacent to Latin/digits or standalone hardware words
    s = s.replace(/[а-яёії0-9a-z]+/gi, (token) => {
      // If token contains at least one Latin char or digit, convert Cyrillic homoglyphs inside it
      if (/[a-z0-9]/i.test(token)) {
        return token.split('').map((ch) => CYR_TO_LAT[ch] || ch).join('');
      }
      // Known transliterated hardware words written in Cyrillic
      const hwCyr = {
        'хеон': 'xeon', 'зеон': 'xeon', 'ксеон': 'xeon',
        'райзен': 'ryzen', 'ризен': 'ryzen',
        'коре': 'core', 'кор': 'core',
        'интел': 'intel', 'амд': 'amd',
        'целерон': 'celeron', 'селерон': 'celeron',
        'пентиум': 'pentium', 'атлон': 'athlon',
        'хуанан': 'huananzhi', 'хуананжи': 'huananzhi',
        'машинист': 'machinist', 'джингша': 'jingsha'
      };
      if (hwCyr[token]) return hwCyr[token];
      return token;
    });
    // Common OCR digit/letter confusions inside hardware tokens
    s = s
      .replace(/\bxe0n\b/g, 'xeon')
      .replace(/\b[il1]ga\s*20[1i][1i]\b/g, 'lga 2011')
      .replace(/\bl6a\s*2011\b/g, 'lga 2011')
      .replace(/\brtx\s*([2345][0o]\d0)/g, (_, m) => 'rtx ' + m.replace(/o/g, '0'))
      .replace(/\bgtx\s*([179]\d{2,3})/g, 'gtx $1')
      .replace(/\brx\s*([45679]\d{2,3})/g, 'rx $1')
      .replace(/\s+/g, ' ')
      .trim();
    return s;
  }

  function normalizeForRussian(text) {
    if (!text) return '';
    let s = String(text).toLowerCase();
    // Convert mixed Latin/digit OCR glitches inside Cyrillic words
    s = s.replace(/[а-яёa-z0-9]+/gi, (token) => {
      if (/[а-яё]/i.test(token)) {
        return token.split('').map((ch) => LAT_TO_CYR[ch] || ch).join('');
      }
      return token;
    });
    return s.replace(/[^\p{L}\p{N}\s()/-]+/gu, ' ').replace(/\s+/g, ' ').trim();
  }

  // ---- RapidFuzz-equivalent algorithms in pure JS ----

  function levenshteinDistance(a, b) {
    if (a === b) return 0;
    const alen = a.length;
    const blen = b.length;
    if (alen === 0) return blen;
    if (blen === 0) return alen;

    let prev = new Uint16Array(blen + 1);
    let curr = new Uint16Array(blen + 1);
    for (let j = 0; j <= blen; j++) prev[j] = j;

    for (let i = 1; i <= alen; i++) {
      curr[0] = i;
      const ca = a.charCodeAt(i - 1);
      for (let j = 1; j <= blen; j++) {
        const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
        const del = prev[j] + 1;
        const ins = curr[j - 1] + 1;
        const sub = prev[j - 1] + cost;
        curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }
    return prev[blen];
  }

  function fuzzyRatio(a, b) {
    if (!a && !b) return 100;
    if (!a || !b) return 0;
    const maxLen = Math.max(a.length, b.length);
    if (maxLen === 0) return 100;
    const dist = levenshteinDistance(a, b);
    return Math.round(((maxLen - dist) / maxLen) * 100);
  }

  /**
   * RapidFuzz-like partial_ratio: finds best alignment of shorter string inside longer string.
   */
  function partialRatio(needle, haystack) {
    if (!needle || !haystack) return 0;
    let shortStr = needle;
    let longStr = haystack;
    if (shortStr.length > longStr.length) {
      shortStr = haystack;
      longStr = needle;
    }
    if (longStr.includes(shortStr)) return 100;

    const m = shortStr.length;
    const n = longStr.length;
    if (m === 0) return 0;

    let best = 0;
    // Slide window of length m (and m-1 / m+1 for 1-char OCR insert/delete)
    const step = n > 600 ? 2 : 1;
    for (let i = 0; i <= n - m; i += step) {
      const sub = longStr.slice(i, i + m);
      const score = fuzzyRatio(shortStr, sub);
      if (score > best) {
        best = score;
        if (best >= 96) return best;
      }
    }
    return best;
  }

  function tokenSetRatio(a, b) {
    if (!a || !b) return 0;
    const tokA = new Set(a.split(/\s+/).filter((t) => t.length >= 2));
    const tokB = new Set(b.split(/\s+/).filter((t) => t.length >= 2));
    if (tokA.size === 0 || tokB.size === 0) return 0;

    const intersection = [];
    const diffA = [];
    const diffB = [];
    for (const t of tokA) {
      if (tokB.has(t)) intersection.push(t);
      else diffA.push(t);
    }
    for (const t of tokB) {
      if (!tokA.has(t)) diffB.push(t);
    }
    intersection.sort();
    diffA.sort();
    diffB.sort();

    const s0 = intersection.join(' ');
    const s1 = (s0 + ' ' + diffA.join(' ')).trim();
    const s2 = (s0 + ' ' + diffB.join(' ')).trim();

    if (!s0) return fuzzyRatio(s1, s2);
    return Math.max(fuzzyRatio(s0, s1), fuzzyRatio(s0, s2), fuzzyRatio(s1, s2));
  }

  // ---- Hardware Entity Extraction ----

  const FUZZY_ANALOG_PHRASES = [
    { phrase: 'аналог', threshold: 83 },
    { phrase: 'эквивалент', threshold: 82 },
    { phrase: 'по мощности как', threshold: 82 },
    { phrase: 'производительность уровня', threshold: 80 },
    { phrase: 'уровня core', threshold: 82 },
    { phrase: 'на уровне i7', threshold: 82 },
    { phrase: 'на уровне i9', threshold: 82 },
    { phrase: 'не уступает i7', threshold: 82 },
    { phrase: 'не уступает i9', threshold: 82 }
  ];

  const FUZZY_SERVER_BRANDS = [
    { phrase: 'huananzhi', threshold: 80 },
    { phrase: 'machinist', threshold: 82 },
    { phrase: 'jingsha', threshold: 82 },
    { phrase: 'kllisre', threshold: 82 },
    { phrase: 'atermiter', threshold: 82 },
    { phrase: 'серверный процессор', threshold: 82 }
  ];

  function extractHardwareProfile(rawText) {
    const hw = normalizeForHardware(rawText);
    const ru = normalizeForRussian(rawText);

    const profile = {
      rawLength: (rawText || '').trim().length,
      hwText: hw,
      ruText: ru,
      // Specific modern/known consumer CPUs with model numbers (e.g. "i7-12700f", "ryzen 5 5600")
      specificConsumerCpus: [],
      // Generic/vague consumer CPU claims without model number (e.g. "core i7", "i9")
      genericConsumerCpus: [],
      // Old Intel Core 1st-7th gen (e.g. i7-3770, i5-4570, i7-6700)
      oldConsumerCpus: [],
      // Server / low-end / scam-associated CPUs & platforms
      xeonOrServer: [],
      lowEndCpus: [],
      scamPlatforms: [],
      // GPUs
      modernGpus: [],
      obsoleteGpus: [],
      // Analog / marketing trick phrases
      analogMatches: [],
      // Negation near "аналог" (e.g. "не аналог", "оригинал, не xeon")
      hasNegatedAnalog: false
    };

    if (!hw) return profile;

    // 1. Specific Intel Core models: i3/i5/i7/i9 + 3-5 digits (e.g. i7-12700F, i5 12400, i7-3770)
    const intelSpecificRe = /\b(?:core\s*)?(i[3579])\s*[-–—]?\s*(\d{3,5}[a-z]{0,2})\b/gi;
    let m;
    while ((m = intelSpecificRe.exec(hw)) !== null) {
      const series = m[1].toLowerCase();
      const numPart = m[2].toLowerCase();
      const digits = parseInt(numPart.replace(/\D/g, ''), 10);
      const label = `${series}-${numPart}`;

      // Filter out false positives like "i7 2024" or "i7 16gb" (already excluded by \d{3,5}, check years)
      if (digits >= 2020 && digits <= 2030) continue;

      if (digits >= 10000 || (digits >= 8000 && digits <= 9999)) {
        if (!profile.specificConsumerCpus.includes(label)) {
          profile.specificConsumerCpus.push(label);
        }
      } else if (digits >= 2000 && digits <= 7999) {
        if (!profile.oldConsumerCpus.includes(label)) {
          profile.oldConsumerCpus.push(label);
        }
      } else if (digits >= 500 && digits <= 999) {
        // 1st gen Core i5-750 / i7-860 etc.
        if (!profile.oldConsumerCpus.includes(label)) {
          profile.oldConsumerCpus.push(label);
        }
      }
    }

    // Also Intel Core Ultra (e.g. Core Ultra 5 245K, Ultra 7 265K)
    const intelUltraRe = /\b(?:core\s*)?ultra\s*([579])\s*[-–—]?\s*(\d{3}[a-z]{0,2})\b/gi;
    while ((m = intelUltraRe.exec(hw)) !== null) {
      const label = `ultra ${m[1]} ${m[2].toLowerCase()}`;
      if (!profile.specificConsumerCpus.includes(label)) {
        profile.specificConsumerCpus.push(label);
      }
    }

    // 2. AMD Ryzen specific models: 4-digit (5600, 9800X3D, 9955HX3D) AND 3-digit Ryzen 200 / AI 300 (Ryzen 7 250)
    const ryzenSpecificRe = /\b(?:ryzen(?:\s*ai)?|r)\s*([3579])\s*[-–—]?\s*([1-9]\d{2,3}[a-z0-9]{0,4})\b/gi;
    while ((m = ryzenSpecificRe.exec(hw)) !== null) {
      const tier = m[1];
      const model = m[2].toLowerCase();
      const digits = parseInt(model.replace(/\D/g, ''), 10);
      if (digits < 200) continue;
      const label = `ryzen ${tier} ${model}`;
      if (digits >= 3000 || (digits >= 200 && digits <= 399)) {
        if (!profile.specificConsumerCpus.includes(label)) {
          profile.specificConsumerCpus.push(label);
        }
      } else if (digits >= 1000 && digits < 3000) {
        if (!profile.oldConsumerCpus.includes(label)) {
          profile.oldConsumerCpus.push(label);
        }
      }
    }

    // 3. Generic / vague consumer CPU claims (e.g. "Core i7", "i9", "Ryzen 7" without model number)
    const genericIntelRe = /\b(?:intel\s*)?(?:core\s+)?(i[3579])(?![\s-]*\d{3,5})\b/gi;
    while ((m = genericIntelRe.exec(hw)) !== null) {
      const label = m[1].toLowerCase();
      if (!profile.genericConsumerCpus.includes(label)) {
        profile.genericConsumerCpus.push(label);
      }
    }

    // 4. Xeon / Server CPUs (catches "Xeon", "Xeon2650", "Xeon E5-2673v3", "E5-2680v4"; ignores "не xeon")
    const xeonRe = /\b(xeon(?:\s*e[357]\s*[-]?\s*\d{4}(?:\s*v\d)?|\s*[-]?\s*\d{4}(?:\s*v\d)?)?|e5\s*[-]?\s*26\d\d(?:\s*v\d)?|e5\s*[-]?\s*16\d\d(?:\s*v\d)?|e3\s*[-]?\s*12\d\d(?:\s*v\d)?)\b/gi;
    while ((m = xeonRe.exec(hw)) !== null) {
      const prefix = hw.slice(Math.max(0, m.index - 12), m.index);
      if (/(?:не|без|no|not)\s+$/i.test(prefix)) continue;
      const label = m[1].replace(/\s+/g, ' ').trim();
      if (!profile.xeonOrServer.includes(label)) {
        profile.xeonOrServer.push(label);
      }
    }

    // 5. Low-end / office CPUs often disguised as gaming i7/i9
    const lowEndRe = /\b(celeron(?:\s*[nj]\d{3,4})?|pentium(?:\s*[gnj]\d{3,4})?|intel\s*n(?:95|97|100|150|200|5095|5105)|j4125|athlon\s*\d{3,4}[a-z]*|fx\s*[-]?\s*[468]\d{3})\b/gi;
    while ((m = lowEndRe.exec(hw)) !== null) {
      const label = m[1].replace(/\s+/g, ' ').trim();
      if (!profile.lowEndCpus.includes(label)) {
        profile.lowEndCpus.push(label);
      }
    }

    // 6. Scam / LGA2011 / Chinese X99/X79 platforms (regex + fuzzy)
    const platformRe = /\b(lga\s*2011(?:-?3)?|x99|x79|huananzhi|machinist|jingsha|kllisre|atermiter)\b/gi;
    while ((m = platformRe.exec(hw)) !== null) {
      const label = m[1].replace(/\s+/g, ' ').trim();
      if (!profile.scamPlatforms.includes(label)) {
        profile.scamPlatforms.push(label);
      }
    }
    for (const item of FUZZY_SERVER_BRANDS) {
      const target = /[а-яё]/i.test(item.phrase) ? ru : hw;
      if (target.length >= item.phrase.length) {
        const score = partialRatio(item.phrase, target);
        if (score >= item.threshold && !profile.scamPlatforms.includes(item.phrase)) {
          profile.scamPlatforms.push(`${item.phrase} (~${score}%)`);
        }
      }
    }

    // 7. Modern GPUs (RTX 20/30/40/50 series, RX 6000/7000/9000, Arc)
    const modernGpuRe = /\b(rtx\s*[2345]0[56789]0(?:\s*(?:ti|super))?|rx\s*[679]\d{3}(?:\s*(?:xt|xtx|gre))?|gtx\s*16[56]0(?:\s*(?:ti|super))?|arc\s*[ab]\d{3})\b/gi;
    while ((m = modernGpuRe.exec(hw)) !== null) {
      const label = m[1].replace(/\s+/g, ' ').trim();
      if (!profile.modernGpus.includes(label)) {
        profile.modernGpus.push(label);
      }
    }

    // 8. Obsolete / mining GPUs
    const obsoleteGpuRe = /\b(rx\s*(?:580|570|560|550|480|470)(?:\s*2048sp)?|gtx\s*(?:1080|1070|1060|1050(?:\s*ti)?|980|970|960|950|750(?:\s*ti)?)|gt\s*(?:1030|730|710|610)|r[79]\s*\d{3})\b/gi;
    while ((m = obsoleteGpuRe.exec(hw)) !== null) {
      const label = m[1].replace(/\s+/g, ' ').trim();
      if (!profile.obsoleteGpus.includes(label)) {
        profile.obsoleteGpus.push(label);
      }
    }

    // 9. Analog / marketing trick phrases (regex + RapidFuzz partialRatio)
    if (/(?:не\s+аналог|не\s+xeon|не\s+зеон|не\s+серверн)/i.test(ru)) {
      profile.hasNegatedAnalog = true;
    }

    const analogRegex = /(?:core\s*)?i[3579]\s*\(?\s*аналог\)?|аналог\s*(?:core\s*)?i[3579]|эквивалент\s*(?:core\s*)?i[3579]|\(\s*аналог\s*\)/gi;
    while ((m = analogRegex.exec(ru)) !== null) {
      const matchStr = m[0].trim();
      if (!profile.analogMatches.some((x) => x.phrase === matchStr)) {
        profile.analogMatches.push({ phrase: matchStr, score: 100, exact: true });
      }
    }

    if (ru.length >= 6) {
      for (const item of FUZZY_ANALOG_PHRASES) {
        const score = partialRatio(item.phrase, ru);
        if (score >= item.threshold) {
          if (!profile.analogMatches.some((x) => x.phrase === item.phrase)) {
            profile.analogMatches.push({ phrase: item.phrase, score, exact: score === 100 });
          }
        }
      }
    }

    return profile;
  }

  /**
   * Compare two hardware lists (e.g. Title CPUs vs Specs CPUs) using fuzzy similarity.
   * Returns { match: boolean, bestScore: number, pair: [a, b] | null }
   */
  function compareModelLists(listA, listB) {
    if (!listA.length || !listB.length) {
      return { comparable: false, match: true, bestScore: 0, pair: null };
    }
    let bestScore = 0;
    let bestPair = [listA[0], listB[0]];
    for (const a of listA) {
      for (const b of listB) {
        // Exact same model number check (e.g. "i7-12700f" vs "i7-12700")
        const cleanA = a.replace(/[^a-z0-9]/g, '');
        const cleanB = b.replace(/[^a-z0-9]/g, '');
        let score = fuzzyRatio(cleanA, cleanB);
        if (cleanA.includes(cleanB) || cleanB.includes(cleanA)) {
          score = Math.max(score, 90);
        }
        if (score > bestScore) {
          bestScore = score;
          bestPair = [a, b];
        }
      }
    }
    return {
      comparable: true,
      match: bestScore >= 78,
      bestScore,
      pair: bestPair
    };
  }

  /**
   * Main local cross-check analyzer.
   * Compares Title, Specs/Description, and Cover OCR text.
   *
   * Returns:
   * {
   *   decided: boolean,       // true if local engine is confident and no Gemini call needed
   *   needsGemini: boolean,   // true if ambiguous (e.g. "аналог" without clear Xeon, or price check wanted)
   *   statusCode: '1'|'2'|'3'|'4',
   *   explanation: string,
   *   confidence: number,     // 0..100
   *   source: 'local',
   *   diagnostics: { titleProfile, specsProfile, ocrProfile, similarity }
   * }
   */
  function analyzeCardLocally({ title = '', specs = '', description = '', ocrText = '', price = '' }) {
    const titleProfile = extractHardwareProfile(title);
    const specsProfile = extractHardwareProfile(`${specs} ${description}`);
    const ocrProfile = extractHardwareProfile(ocrText);

    const allProfiles = [
      { name: 'заголовке', p: titleProfile },
      { name: 'характеристиках/описании', p: specsProfile },
      { name: 'обложке (OCR)', p: ocrProfile }
    ];

    const allSpecificCpus = unique([
      ...titleProfile.specificConsumerCpus,
      ...specsProfile.specificConsumerCpus,
      ...ocrProfile.specificConsumerCpus
    ]);
    const allGenericCpus = unique([
      ...titleProfile.genericConsumerCpus,
      ...specsProfile.genericConsumerCpus,
      ...ocrProfile.genericConsumerCpus
    ]);
    const allOldCpus = unique([
      ...titleProfile.oldConsumerCpus,
      ...specsProfile.oldConsumerCpus,
      ...ocrProfile.oldConsumerCpus
    ]);
    const allXeon = unique([
      ...titleProfile.xeonOrServer,
      ...specsProfile.xeonOrServer,
      ...ocrProfile.xeonOrServer
    ]);
    const allLowEnd = unique([
      ...titleProfile.lowEndCpus,
      ...specsProfile.lowEndCpus,
      ...ocrProfile.lowEndCpus
    ]);
    const allScamPlatforms = unique([
      ...titleProfile.scamPlatforms,
      ...specsProfile.scamPlatforms,
      ...ocrProfile.scamPlatforms
    ]);
    const allModernGpus = unique([
      ...titleProfile.modernGpus,
      ...specsProfile.modernGpus,
      ...ocrProfile.modernGpus
    ]);
    const allObsoleteGpus = unique([
      ...titleProfile.obsoleteGpus,
      ...specsProfile.obsoleteGpus,
      ...ocrProfile.obsoleteGpus
    ]);
    const allAnalog = [
      ...titleProfile.analogMatches.map((x) => ({ ...x, where: 'заголовке' })),
      ...specsProfile.analogMatches.map((x) => ({ ...x, where: 'описании/ТТХ' })),
      ...ocrProfile.analogMatches.map((x) => ({ ...x, where: 'обложке (OCR)' }))
    ];
    const hasNegatedAnalog =
      titleProfile.hasNegatedAnalog || specsProfile.hasNegatedAnalog || ocrProfile.hasNegatedAnalog;

    const claimsConsumerCpu = allSpecificCpus.length > 0 || allGenericCpus.length > 0;
    const hasServerOrScamPlatform = allXeon.length > 0 || allScamPlatforms.length > 0;

    // Cross-source fuzzy similarity (Title vs Specs, Title vs OCR, Specs vs OCR)
    const titleVsSpecsTokens = tokenSetRatio(titleProfile.hwText, specsProfile.hwText);
    const titleVsOcrTokens = ocrProfile.rawLength > 4 ? tokenSetRatio(titleProfile.hwText, ocrProfile.hwText) : null;
    const specsVsOcrTokens = ocrProfile.rawLength > 4 ? tokenSetRatio(specsProfile.hwText, ocrProfile.hwText) : null;

    const cpuTitleVsSpecs = compareModelLists(
      [...titleProfile.specificConsumerCpus, ...titleProfile.oldConsumerCpus],
      [...specsProfile.specificConsumerCpus, ...specsProfile.oldConsumerCpus]
    );
    const cpuOcrVsSpecs = compareModelLists(
      [...ocrProfile.specificConsumerCpus, ...ocrProfile.oldConsumerCpus],
      [...specsProfile.specificConsumerCpus, ...specsProfile.oldConsumerCpus]
    );
    const gpuTitleVsSpecs = compareModelLists(
      [...titleProfile.modernGpus, ...titleProfile.obsoleteGpus],
      [...specsProfile.modernGpus, ...specsProfile.obsoleteGpus]
    );
    const gpuOcrVsSpecs = compareModelLists(
      [...ocrProfile.modernGpus, ...ocrProfile.obsoleteGpus],
      [...specsProfile.modernGpus, ...specsProfile.obsoleteGpus]
    );

    const diagnostics = {
      titleProfile,
      specsProfile,
      ocrProfile,
      similarity: {
        titleVsSpecsTokens,
        titleVsOcrTokens,
        specsVsOcrTokens,
        cpuTitleVsSpecs,
        cpuOcrVsSpecs,
        gpuTitleVsSpecs,
        gpuOcrVsSpecs
      }
    };

    // === CHECK 1: AntiXeon hard rule — ANY Xeon / LGA2011 / X99 / X79 / Huananzhi => instant 🔴 in the bin! ===
    if (hasServerOrScamPlatform && !hasNegatedAnalog) {
      const hiddenWhere = allProfiles
        .filter(({ p }) => p.xeonOrServer.length > 0 || p.scamPlatforms.length > 0)
        .map(({ name }) => name)
        .join(', ');
      const hiddenList = unique([...allXeon, ...allScamPlatforms]).join(', ');

      if (claimsConsumerCpu) {
        const claimedWhere = allProfiles
          .filter(({ p }) => p.specificConsumerCpus.length > 0 || p.genericConsumerCpus.length > 0)
          .map(({ name }) => name)
          .join(', ');
        const claimedList = unique([...allSpecificCpus, ...allGenericCpus]).join(', ');
        return {
          decided: true,
          needsGemini: false,
          statusCode: '1',
          confidence: 100,
          source: 'local',
          explanation: `Подмена на Xeon (в утиль): в ${claimedWhere} указано «${claimedList}», но в ${hiddenWhere} обнаружен серверный комплект (${hiddenList}).`,
          diagnostics
        };
      }

      return {
        decided: true,
        needsGemini: false,
        statusCode: '1',
        confidence: 100,
        source: 'local',
        explanation: `Обнаружен Xeon / серверная платформа (в утиль): в ${hiddenWhere} найдено (${hiddenList}).`,
        diagnostics
      };
    }

    // Claims Core i7/i9, but specs/OCR actually contain Celeron / N95 / N100 / Pentium
    if (claimsConsumerCpu && allLowEnd.length > 0 && allSpecificCpus.length === 0) {
      return {
        decided: true,
        needsGemini: false,
        statusCode: '1',
        confidence: 95,
        source: 'local',
        explanation: `Несоответствие характеристик: заявлен ${allGenericCpus.join('/')}, но фактически в данных указан бюджетный процессор (${allLowEnd.join(', ')}).`,
        diagnostics
      };
    }

    // === CHECK 2: Cross-source CPU/GPU model mismatch (Title vs Specs vs OCR) ===
    if (cpuTitleVsSpecs.comparable && !cpuTitleVsSpecs.match) {
      return {
        decided: true,
        needsGemini: false,
        statusCode: '1',
        confidence: 92,
        source: 'local',
        explanation: `Конфликт между заголовком и характеристиками: в заголовке «${cpuTitleVsSpecs.pair[0]}», а в ТТХ/описании «${cpuTitleVsSpecs.pair[1]}» (совпадение ${cpuTitleVsSpecs.bestScore}%).`,
        diagnostics
      };
    }
    if (cpuOcrVsSpecs.comparable && !cpuOcrVsSpecs.match) {
      return {
        decided: true,
        needsGemini: false,
        statusCode: '1',
        confidence: 90,
        source: 'local',
        explanation: `Конфликт между обложкой (OCR) и характеристиками: на картинке «${cpuOcrVsSpecs.pair[0]}», а в ТТХ «${cpuOcrVsSpecs.pair[1]}» (совпадение ${cpuOcrVsSpecs.bestScore}%).`,
        diagnostics
      };
    }
    if (gpuTitleVsSpecs.comparable && !gpuTitleVsSpecs.match) {
      return {
        decided: true,
        needsGemini: false,
        statusCode: '1',
        confidence: 90,
        source: 'local',
        explanation: `Конфликт видеокарты: в заголовке «${gpuTitleVsSpecs.pair[0]}», а в ТТХ/описании «${gpuTitleVsSpecs.pair[1]}».`,
        diagnostics
      };
    }
    if (gpuOcrVsSpecs.comparable && !gpuOcrVsSpecs.match) {
      return {
        decided: true,
        needsGemini: false,
        statusCode: '1',
        confidence: 88,
        source: 'local',
        explanation: `Конфликт видеокарты на обложке (OCR) и в ТТХ: на картинке «${gpuOcrVsSpecs.pair[0]}», в характеристиках «${gpuOcrVsSpecs.pair[1]}».`,
        diagnostics
      };
    }

    // === CHECK 3: "Аналог" / "Эквивалент" WITH cross-check (not blind ban!) ===
    if (allAnalog.length > 0 && !hasNegatedAnalog) {
      const topMatch = allAnalog.sort((a, b) => b.score - a.score)[0];

      // 3A: "Аналог" + no real specific modern CPU anywhere (or old/server CPU present) => Confident SCAM
      if (allSpecificCpus.length === 0 || hasServerOrScamPlatform || allOldCpus.length > 0) {
        return {
          decided: true,
          needsGemini: false,
          statusCode: '1',
          confidence: 94,
          source: 'local',
          explanation: `Маркетинговая уловка: в ${topMatch.where} найдено «${topMatch.phrase}» (${topMatch.score}%), при этом конкретная современная модель процессора в заголовке, ТТХ и на обложке не подтверждена.`,
          diagnostics
        };
      }

      // 3B: "Аналог" found, BUT a real specific modern CPU IS present in specs/title => Ambiguous! Escalate to Gemini if available.
      return {
        decided: false,
        needsGemini: true,
        statusCode: '1',
        confidence: 60,
        source: 'local',
        explanation: `Найдено «${topMatch.phrase}» в ${topMatch.where}, но в ТТХ указана модель ${allSpecificCpus.join(', ')}. Нужна перепроверка контекста.`,
        diagnostics
      };
    }

    // === CHECK 4: Generic CPU claim ("Core i7" / "i9") without exact model number anywhere ===
    if (allGenericCpus.length > 0 && allSpecificCpus.length === 0 && allOldCpus.length === 0) {
      return {
        decided: false,
        needsGemini: true,
        statusCode: '1',
        confidence: 70,
        source: 'local',
        explanation: `Скрыта точная модель процессора: указано только «${allGenericCpus.join(', ')}» без номера поколения (например, 12400F / 14700F) ни в заголовке, ни в ТТХ, ни на обложке.`,
        diagnostics
      };
    }

    // === CHECK 5: Obsolete / mining hardware (honestly listed, no disguise) ===
    if (hasServerOrScamPlatform || allOldCpus.length > 0 || allObsoleteGpus.length > 0) {
      const oldParts = unique([...allXeon, ...allScamPlatforms, ...allOldCpus, ...allObsoleteGpus]);
      return {
        decided: true,
        needsGemini: false,
        statusCode: '4',
        confidence: 90,
        source: 'local',
        explanation: `Устаревшие комплектующие (локальная сверка): обнаружены компоненты прошлых лет (${oldParts.join(', ')}).`,
        diagnostics
      };
    }

    // === CHECK 6: Consistent modern hardware across sources ===
    if (allSpecificCpus.length > 0) {
      const cpuSummary = allSpecificCpus.slice(0, 2).join(', ');
      const gpuSummary = allModernGpus.length > 0 ? ` + ${allModernGpus.slice(0, 2).join(', ')}` : '';
      const ocrNote = ocrProfile.rawLength > 4
        ? ` Обложка (OCR) проверена, конфликтов с ТТХ не найдено.`
        : '';

      return {
        decided: true,
        needsGemini: false,
        statusCode: '2',
        confidence: 85,
        source: 'local',
        explanation: `Локальная сверка пройдена: подтверждён ${cpuSummary}${gpuSummary}. Конфликтов между заголовком, описанием и характеристиками не выявлено.${ocrNote}`,
        diagnostics
      };
    }

    // === CHECK 7: Not enough structured hardware data extracted ===
    return {
      decided: false,
      needsGemini: true,
      statusCode: '2',
      confidence: 40,
      source: 'local',
      explanation: `Локальный анализатор не нашёл явного обмана, но недостаточно данных о модели CPU/GPU для 100% вердикта. Советую свериться с карточкой.`,
      diagnostics
    };
  }

  function unique(arr) {
    return Array.from(new Set(arr.filter(Boolean)));
  }

  // ---- Slot/Entity Tokenizer (1:1 parity with training/slot_tokenizer.py) ----

  const TRANSFORMER_VOCAB = [
    '[PAD]', '[CLS]', '[SEP]', '[UNK]',
    'IS_LAPTOP',
    'CPU_I3_MOD', 'CPU_I5_MOD', 'CPU_I7_MOD', 'CPU_I9_MOD',
    'CPU_I5_GEN12', 'CPU_I5_GEN13', 'CPU_I5_GEN14',
    'CPU_I7_GEN12', 'CPU_I7_GEN13', 'CPU_I7_GEN14', 'CPU_I9_GEN14',
    'CPU_R5_MOD', 'CPU_R7_MOD', 'CPU_R7_X3D',
    'CPU_ULTRA', 'CPU_FAKE_ULTRA',
    'CPU_GENERIC_I3', 'CPU_GENERIC_I5', 'CPU_GENERIC_I7', 'CPU_GENERIC_I9',
    'CPU_OLD_INTEL', 'CPU_XEON', 'CPU_LOW_END',
    'PLAT_LGA2011', 'PLAT_X99_X79', 'PLAT_CN_BRAND',
    'GPU_OBSOLETE',
    'GPU_RTX3050', 'GPU_RTX3060', 'GPU_RTX3070', 'GPU_RTX3080_90',
    'GPU_RX6600_7600', 'GPU_RX_MID_HIGH',
    'GPU_RTX4050', 'GPU_RTX4060', 'GPU_RTX4060TI', 'GPU_RTX4070', 'GPU_RTX4080_90',
    'GPU_RTX5060', 'GPU_RTX5060TI', 'GPU_RTX5070', 'GPU_RTX5080_90',
    'RAM_DDR5_16', 'RAM_DDR5_32', 'RAM_DDR5',
    'CUE_ANALOG', 'CUE_NEGATED_ANALOG', 'CUE_NO_CPU_MODEL',
    'CUE_CPU_CONFLICT', 'CUE_GPU_CONFLICT',
    'CUE_CORE_COUNT_HYPE', 'CUE_UNREAL_SPECS',
    'PRICE_UNK',
    'PRICE_LT_25K', 'PRICE_25_40K', 'PRICE_40_60K', 'PRICE_60_85K',
    'PRICE_85_115K', 'PRICE_115_150K', 'PRICE_150_200K', 'PRICE_GT_200K',
    'RATIO_UNK',
    'RATIO_DUMPING', 'RATIO_LOW', 'RATIO_FAIR', 'RATIO_HIGH', 'RATIO_EXTREME'
  ];

  const TRANSFORMER_TOKEN_TO_ID = Object.fromEntries(TRANSFORMER_VOCAB.map((t, i) => [t, i]));

  // Default fallback rates: how many units of currency per 1 RUB (overridden by live open.er-api.com/v6/latest/RUB)
  const DEFAULT_RATES_PER_RUB = {
    RUB: 1,
    KZT: 5.4,
    BYN: 0.035,
    UZS: 145,
    AMD: 4.3,
    KGS: 0.98,
    USD: 0.011,
    EUR: 0.010
  };

  /**
   * Extracts the real current product price from card text, skipping installment lines
   * like "67 016 ₸ × 12 мес" or "5 000 ₽ / мес".
   */
  function extractBestPriceFromText(text) {
    if (!text) return '';
    // Remove installment segments: "67 016 ₸ × 12 мес", "28 901 ₸ x 6 мес", "5 000 ₽ в месяц", "5 000 ₽/мес"
    const cleaned = String(text)
      .replace(/\d[\d\s\u00A0\u2009.,]{1,14}\s*(?:₽|₸|тг|BYN|Br|сум|so'?m|UZS|֏|драм|AMD|сом|KGS|с\.|\$|€|р\.)\s*(?:[×xх*]\s*\d+\s*мес(?:яц(?:а|ев)?)?|\/\s*мес(?:яц)?|в\s*мес(?:яц)?)/gi, ' ');

    const matches = Array.from(
      cleaned.matchAll(/(\d[\d\s\u00A0\u2009]{1,12}(?:[.,]\d{1,2})?)\s*(₽|₸|тг|BYN|Br|сум|so'?m|UZS|֏|драм|AMD|сом|KGS|\$|€|р\.)/gi)
    );
    if (!matches.length) return '';
    // First non-installment currency price on WB/Ozon/YM is the current discounted price
    return `${matches[0][1].trim()} ${matches[0][2]}`;
  }

  function detectCurrency(priceText, hostname = '') {
    const s = String(priceText || '');
    if (/₸|тг|kzt/i.test(s)) return 'KZT';
    if (/byn|\bbr\b|бел/i.test(s)) return 'BYN';
    if (/сум|so'?m|uzs/i.test(s)) return 'UZS';
    if (/֏|драм|amd/i.test(s)) return 'AMD';
    if (/сом|kgs/i.test(s)) return 'KGS';
    if (/\$|usd/i.test(s)) return 'USD';
    if (/€|eur/i.test(s)) return 'EUR';
    if (/₽|руб/i.test(s)) return 'RUB';

    // Infer from marketplace TLD if symbol is ambiguous ("р." or absent)
    const h = String(hostname || '').toLowerCase();
    if (h.endsWith('.kz') || h.includes('.kz/')) return 'KZT';
    if (h.endsWith('.by') || h.includes('.by/')) return 'BYN';
    if (h.endsWith('.uz') || h.includes('.uz/')) return 'UZS';
    if (h.endsWith('.am') || h.includes('.am/')) return 'AMD';
    if (h.endsWith('.kg') || h.includes('.kg/')) return 'KGS';
    return 'RUB';
  }

  function parsePriceToRub(priceText, fxRates = null, hostname = '') {
    if (typeof priceText === 'number' && Number.isFinite(priceText)) return Math.round(priceText);
    if (!priceText) return 0;
    const str = String(priceText);
    // Reject installment-only strings
    if (/(?:[×xх*]\s*\d+\s*мес|\/\s*мес|в\s*мес)/i.test(str)) return 0;

    // Normalize spaces and decimal separator
    const numMatch = str.replace(/[\s\u00A0\u2009]+/g, '').match(/\d+(?:[.,]\d{1,2})?/);
    if (!numMatch) return 0;
    const val = parseFloat(numMatch[0].replace(',', '.'));
    if (!val || val <= 0) return 0;

    const currency = detectCurrency(str, hostname);
    const rates = { ...DEFAULT_RATES_PER_RUB, ...(fxRates || {}) };
    const perRub = rates[currency] || 1;
    return Math.round(val / perRub);
  }

  function priceToToken(priceRub) {
    if (!priceRub || priceRub <= 0) return 'PRICE_UNK';
    if (priceRub < 25000) return 'PRICE_LT_25K';
    if (priceRub < 40000) return 'PRICE_25_40K';
    if (priceRub < 60000) return 'PRICE_40_60K';
    if (priceRub < 85000) return 'PRICE_60_85K';
    if (priceRub < 115000) return 'PRICE_85_115K';
    if (priceRub < 150000) return 'PRICE_115_150K';
    if (priceRub < 200000) return 'PRICE_150_200K';
    return 'PRICE_GT_200K';
  }

  function extractSlotFieldTokens(rawText) {
    const hw = normalizeForHardware(rawText);
    const ru = normalizeForRussian(rawText);
    const toks = [];
    const cpuSigs = [];
    const gpuSigs = [];
    if (!hw) return { toks, cpuSigs, gpuSigs };

    if (/(?:ноутбук|утук|laptop|notebook)/i.test(ru) || /\b(?:15\.6|16\.2|16\.5|17\.3)\s*(?:"|дюйм)/i.test(hw)) {
      toks.push('IS_LAPTOP');
    }

    let m;
    const intelRe = /\b(?:core\s*)?(i[3579])\s*[-–]?\s*(\d{3,5}[a-z]{0,3})\b/gi;
    while ((m = intelRe.exec(hw)) !== null) {
      const tier = m[1].toLowerCase();
      const model = m[2].toLowerCase();
      const digits = parseInt(model.replace(/\D/g, ''), 10);
      if (digits >= 2020 && digits <= 2030) continue;
      cpuSigs.push(`${tier}-${digits}`);
      if (digits >= 10000) {
        toks.push(`CPU_${tier.toUpperCase()}_MOD`);
        if (tier === 'i5' && digits >= 12000 && digits < 13000) toks.push('CPU_I5_GEN12');
        else if (tier === 'i5' && digits >= 13000 && digits < 14000) toks.push('CPU_I5_GEN13');
        else if (tier === 'i5' && digits >= 14000) toks.push('CPU_I5_GEN14');
        else if (tier === 'i7' && digits >= 12000 && digits < 13000) toks.push('CPU_I7_GEN12');
        else if (tier === 'i7' && digits >= 13000 && digits < 14000) toks.push('CPU_I7_GEN13');
        else if (tier === 'i7' && digits >= 14000) toks.push('CPU_I7_GEN14');
        else if (tier === 'i9' && digits >= 14000) toks.push('CPU_I9_GEN14');
      } else if (digits >= 2000 && digits <= 9999) {
        toks.push('CPU_OLD_INTEL');
      }
    }

    if (/\b(?:ultra\s*x[579]|290\s*hx(?:\s*plus)?|ultra\s*5\s*338h|338h)\b/i.test(hw)) {
      toks.push('CPU_FAKE_ULTRA');
      toks.push('CPU_ULTRA');
    } else if (/\b(?:core\s*)?ultra\s*[579]\s*[-–]?\s*\d{3}[a-z]{0,3}\b/i.test(hw)) {
      toks.push('CPU_ULTRA');
      cpuSigs.push('ultra');
    }

    const ryzenRe = /\b(?:ryzen(?:\s*ai)?|r)\s*([3579])\s*[-–]?\s*([1-9]\d{2,3}[a-z0-9]{0,4})\b/gi;
    while ((m = ryzenRe.exec(hw)) !== null) {
      const tier = m[1];
      const model = m[2].toLowerCase();
      const digits = parseInt(model.replace(/\D/g, ''), 10);
      if (digits < 200) continue;
      cpuSigs.push(`r${tier}-${digits}`);
      if (digits >= 1000 && digits < 3000) toks.push('CPU_OLD_INTEL');
      else if (model.includes('x3d')) toks.push('CPU_R7_X3D');
      else if (tier === '5') toks.push('CPU_R5_MOD');
      else toks.push('CPU_R7_MOD');
    }

    const genIntelRe = /\b(?:intel\s*)?(?:core\s+)?(i[3579])(?![\s-]*\d{3,5})\b/gi;
    while ((m = genIntelRe.exec(hw)) !== null) {
      toks.push(`CPU_GENERIC_${m[1].toUpperCase()}`);
    }

    const xeonRe = /\b(xeon(?:\s*e[357]\s*-?\s*\d{4}|\s*-?\s*\d{4})?|e5\s*-?\s*26\d\d)\b/gi;
    while ((m = xeonRe.exec(hw)) !== null) {
      const prefix = hw.slice(Math.max(0, m.index - 12), m.index);
      if (!/(?:не|без|no)\s+$/i.test(prefix)) {
        toks.push('CPU_XEON');
        cpuSigs.push('xeon');
      }
    }

    if (/\b(celeron(?:\s*[nj]\d{3,4})?|pentium(?:\s*[gnj]\d{3,4})?|intel\s*n(?:95|97|100|3350|4020|5095|5105)|j4125|fx\s*-?\s*[468]\d{3}|athlon\s*\d{3,4}[a-z]*)\b/i.test(hw)) {
      toks.push('CPU_LOW_END');
      cpuSigs.push('low_end');
    }

    if (/\blga\s*2011/i.test(hw)) toks.push('PLAT_LGA2011');
    if (/\b(x99|x79)\b/i.test(hw)) toks.push('PLAT_X99_X79');
    if (/\b(huananzhi|machinist|jingsha|kllisre|atermiter)\b/i.test(hw)) toks.push('PLAT_CN_BRAND');

    const gpuPatterns = [
      [/\brtx\s*50[89]0\b/i, 'GPU_RTX5080_90', 'rtx5080'],
      [/\brtx\s*5070(?:\s*ti)?\b/i, 'GPU_RTX5070', 'rtx5070'],
      [/\brtx\s*5060\s*ti\b/i, 'GPU_RTX5060TI', 'rtx5060ti'],
      [/\brtx\s*5060\b(?!\s*ti)/i, 'GPU_RTX5060', 'rtx5060'],
      [/\brtx\s*40[89]0(?:\s*super)?\b/i, 'GPU_RTX4080_90', 'rtx4080'],
      [/\brtx\s*4070(?:\s*(?:ti|super))?\b/i, 'GPU_RTX4070', 'rtx4070'],
      [/\brtx\s*4060\s*ti\b/i, 'GPU_RTX4060TI', 'rtx4060ti'],
      [/\brtx\s*4060\b(?!\s*ti)/i, 'GPU_RTX4060', 'rtx4060'],
      [/\brtx\s*4050\b/i, 'GPU_RTX4050', 'rtx4050'],
      [/\brtx\s*30[89]0(?:\s*ti)?\b/i, 'GPU_RTX3080_90', 'rtx3080'],
      [/\brtx\s*3070(?:\s*ti)?\b/i, 'GPU_RTX3070', 'rtx3070'],
      [/\brtx\s*3060(?:\s*ti)?\b/i, 'GPU_RTX3060', 'rtx3060'],
      [/\brtx\s*3050\b/i, 'GPU_RTX3050', 'rtx3050'],
      [/\brx\s*(?:6[789]00|7[789]00|90[67]0)(?:\s*(?:xt|xtx|gre))?\b/i, 'GPU_RX_MID_HIGH', 'rx_high'],
      [/\brx\s*[67]600(?:\s*xt)?\b/i, 'GPU_RX6600_7600', 'rx6600'],
      [/\b(rx\s*vega(?:\s*(?:56|64|8\s*gb))?|vega\s*8\s*gb\s*hbm2|rx\s*(?:590|580|570|560|550|480|470)(?:\s*2048sp)?|gtx\s*(?:1080|1070|1060|1050|980|970|960|950|750)(?:\s*ti)?|gt\s*(?:1030|730|710|610)|r[79]\s*\d{3})\b/i, 'GPU_OBSOLETE', 'old_gpu']
    ];
    for (const [pat, tokName, sig] of gpuPatterns) {
      if (pat.test(hw)) {
        toks.push(tokName);
        gpuSigs.push(sig);
      }
    }

    if (/\bddr\s*5\b|\bam\s*5\b/i.test(hw)) {
      if (/\b32\s*(?:gb|гб)\s*(?:ddr\s*5)?|ddr\s*5\s*32/i.test(hw)) toks.push('RAM_DDR5_32');
      else if (/\b16\s*(?:gb|гб)\s*(?:ddr\s*5)?|ddr\s*5\s*16/i.test(hw)) toks.push('RAM_DDR5_16');
      else toks.push('RAM_DDR5');
    }

    if (/(?:^|\s)(?:8|10|12|14|16|24)\s*[-]?\s*ядер/i.test(ru)) {
      toks.push('CUE_CORE_COUNT_HYPE');
    }

    if (
      /(?:^|[\s,(/|•])(?:64|128)\s*(?:gb|гб|gб)/i.test(hw) ||
      /(?:^|[\s,(/|•])(?:2048|4096)\s*(?:gb|гб)/i.test(hw) ||
      /(?:^|[\s,(/|•])(?:2|4)\s*(?:tb|тб)(?:\s|$|[,)/|•])/i.test(hw) ||
      /(?:^|[\s,(/|•])(?:15000|20000|25000|30000)\s*(?:mah|мач|ма\.?ч)/i.test(ru) ||
      /(?:4k\s*[-•/]?\s*(?:144|165|240)\s*(?:hz|гц)|240\s*(?:hz|гц).*4k)/i.test(ru)
    ) {
      toks.push('CUE_UNREAL_SPECS');
    }

    if (/(?:не\s+аналог|не\s+xeon|не\s+зеон)/i.test(ru)) {
      toks.push('CUE_NEGATED_ANALOG');
    } else if (/(?:аналог|анапог|эквивалент|эквивапент|по\s+мощности\s+как|на\s+уровне\s+(?:core|i[579]))/i.test(ru)) {
      toks.push('CUE_ANALOG');
    }

    return {
      toks: unique(toks),
      cpuSigs: unique(cpuSigs),
      gpuSigs: unique(gpuSigs)
    };
  }

  const CPU_USD = {
    CPU_I3_MOD: 100,
    CPU_I5_GEN12: 120,
    CPU_I5_GEN13: 175,
    CPU_I5_GEN14: 210,
    CPU_I5_MOD: 150,
    CPU_I7_GEN12: 260,
    CPU_I7_GEN13: 340,
    CPU_I7_GEN14: 395,
    CPU_I7_MOD: 300,
    CPU_I9_GEN14: 580,
    CPU_I9_MOD: 500,
    CPU_R5_MOD: 155,
    CPU_R7_MOD: 270,
    CPU_R7_X3D: 450,
    CPU_ULTRA: 340,
    CPU_OLD_INTEL: 55,
    CPU_XEON: 45,
    CPU_LOW_END: 60
  };

  const GPU_USD = {
    GPU_OBSOLETE: 85,
    GPU_RTX3050: 240,
    GPU_RTX3060: 310,
    GPU_RTX3070: 350,
    GPU_RTX3080_90: 520,
    GPU_RX6600_7600: 290,
    GPU_RX_MID_HIGH: 560,
    GPU_RTX4050: 340,
    GPU_RTX4060: 420,
    GPU_RTX4060TI: 540,
    GPU_RTX4070: 780,
    GPU_RTX4080_90: 1350,
    GPU_RTX5060: 650,
    GPU_RTX5060TI: 820,
    GPU_RTX5070: 1150,
    GPU_RTX5080_90: 1850
  };

  function estimateFairPriceRub(allTokens, usdToRub = 90.0, rawCombinedText = '') {
    const tokSet = new Set(allTokens);
    const isLaptop = tokSet.has('IS_LAPTOP');

    let cpuUsd = 0;
    for (const [k, v] of Object.entries(CPU_USD)) {
      if (tokSet.has(k) && v > cpuUsd) cpuUsd = v;
    }
    let gpuUsd = 0;
    for (const [k, v] of Object.entries(GPU_USD)) {
      if (tokSet.has(k) && v > gpuUsd) gpuUsd = v;
    }
    if (cpuUsd === 0 && gpuUsd === 0) return 0;

    // December 2026 global DRAM/HBM shortage RAM pricing (both DDR4 & DDR5 surged!)
    // DDR4 16GB ~$125 | DDR4 32GB ~$200 | DDR5 16GB ~$205 | DDR5 32GB ~$440
    const hwAll = normalizeForHardware(rawCombinedText);
    const has32Gb = /\b32\s*(?:gb|гб)\b/i.test(hwAll);
    let ramUsd = 125; // Default 16GB DDR4
    if (tokSet.has('RAM_DDR5_32')) ramUsd = 440;
    else if (tokSet.has('RAM_DDR5_16')) ramUsd = 205;
    else if (tokSet.has('RAM_DDR5')) ramUsd = has32Gb ? 440 : 205;
    else if (has32Gb) ramUsd = 200; // 32GB DDR4

    let baseUsd = 0;
    if (isLaptop) {
      // Laptop: chassis + display + battery + cooling + seller margin + RAM tier share
      const laptopRamAdj = Math.round((ramUsd - 125) * 0.55);
      baseUsd = gpuUsd >= 200
        ? 480 + Math.trunc(cpuUsd * 0.75) + Math.trunc(gpuUsd * 1.05) + laptopRamAdj
        : 340 + Math.trunc(cpuUsd * 0.9) + Math.round(laptopRamAdj * 0.7);
    } else {
      // Desktop PC: mobo + SSD + PSU + case + cooler + fair seller/marketplace margin (~$350) + CPU + GPU + 2026 RAM
      baseUsd = 350 + cpuUsd + gpuUsd + ramUsd;
    }
    return Math.round(baseUsd * usdToRub);
  }

  function ratioToToken(listingPriceRub, fairPriceRub) {
    if (!listingPriceRub || listingPriceRub <= 0 || !fairPriceRub || fairPriceRub <= 0) return 'RATIO_UNK';
    const ratio = listingPriceRub / fairPriceRub;
    if (ratio < 0.52) return 'RATIO_DUMPING';
    if (ratio < 0.80) return 'RATIO_LOW';
    if (ratio <= 1.28) return 'RATIO_FAIR';
    if (ratio <= 1.60) return 'RATIO_HIGH';
    return 'RATIO_EXTREME';
  }

  /**
   * Extracts median RUB price from DuckDuckGo search snippets (filters out junk < 10k and > 900k).
   */
  function extractMedianPriceRubFromDdg(ddgText, fxRates = null) {
    if (!ddgText) return 0;
    const cleaned = String(ddgText)
      .replace(/\d[\d\s\u00A0.,]{1,12}\s*(?:₽|₸|тг|BYN|руб|р\.)\s*(?:[×xх*]\s*\d+\s*мес|\/\s*мес|в\s*мес)/gi, ' ');
    const prices = [];
    const re = /(\d[\d\s\u00A0]{3,10})\s*(₽|руб\.?|р\.|₸|тг|BYN|\$)/gi;
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      const rub = parsePriceToRub(`${m[1]} ${m[2]}`, fxRates, '');
      if (rub >= 12000 && rub <= 800000) {
        prices.push(rub);
      }
    }
    if (prices.length < 2) return prices[0] || 0;
    prices.sort((a, b) => a - b);
    const mid = Math.floor(prices.length / 2);
    return prices.length % 2 === 1 ? prices[mid] : Math.round((prices[mid - 1] + prices[mid]) / 2);
  }

  // Regional retail multiplier vs global USD baseline (e.g. Russia parallel import vs Kazakhstan direct retail)
  const REGIONAL_MARKET_MULT = {
    RUB: 1.12,
    KZT: 0.96,
    BYN: 1.06,
    UZS: 1.05,
    AMD: 1.02,
    KGS: 1.02,
    USD: 1.0,
    EUR: 1.08
  };

  const CURRENCY_SYMBOL = {
    RUB: '₽',
    KZT: '₸',
    BYN: 'BYN',
    UZS: 'сум',
    AMD: '֏',
    KGS: 'сом',
    USD: '$',
    EUR: '€'
  };

  function parseNativePrice(priceText) {
    if (typeof priceText === 'number' && Number.isFinite(priceText)) return Math.round(priceText);
    if (!priceText) return 0;
    const str = String(priceText);
    if (/(?:[×xх*]\s*\d+\s*мес|\/\s*мес|в\s*мес)/i.test(str)) return 0;
    const numMatch = str.replace(/[\s\u00A0\u2009]+/g, '').match(/\d+(?:[.,]\d{1,2})?/);
    if (!numMatch) return 0;
    const val = parseFloat(numMatch[0].replace(',', '.'));
    return val > 0 ? val : 0;
  }

  function encodeForTransformer(
    { title = '', specs = '', description = '', ocrText = '', price = '', fxRates = null, hostname = '', marketPriceRub = 0 },
    maxLen = 36
  ) {
    const t = extractSlotFieldTokens(title);
    const s = extractSlotFieldTokens(`${specs} ${description}`);
    const o = extractSlotFieldTokens(ocrText);

    const rates = { ...DEFAULT_RATES_PER_RUB, ...(fxRates || {}) };
    const currency = detectCurrency(price, hostname);
    const currencySymbol = CURRENCY_SYMBOL[currency] || currency;
    const perRub = rates[currency] || 1;
    const usdPerRub = rates.USD || DEFAULT_RATES_PER_RUB.USD;
    const usdToRub = usdPerRub > 0 ? 1 / usdPerRub : 90.0;
    const usdToNative = usdToRub * perRub;
    const regionMult = REGIONAL_MARKET_MULT[currency] || 1.0;

    const nativePrice = Math.round(parseNativePrice(price));
    const priceRub = parsePriceToRub(price, fxRates, hostname);

    // Compute fair price directly in native currency (USD baseline + Dec 2026 DDR4/DDR5 RAM * live USD->native rate * regional factor)
    const combinedRaw = `${title} ${specs} ${description} ${ocrText}`;
    const fairPriceNative =
      marketPriceRub && marketPriceRub > 0
        ? Math.round(marketPriceRub * perRub)
        : Math.round(estimateFairPriceRub([...t.toks, ...s.toks, ...o.toks], usdToNative, combinedRaw) * regionMult);

    const fairPriceRub = fairPriceNative > 0 ? Math.round(fairPriceNative / perRub) : 0;
    const priceRatio =
      nativePrice > 0 && fairPriceNative > 0 ? Number((nativePrice / fairPriceNative).toFixed(2)) : null;
    const globalToks = [priceToToken(priceRub), ratioToToken(nativePrice, fairPriceNative)];

    if (t.cpuSigs.length && s.cpuSigs.length && !t.cpuSigs.some((x) => s.cpuSigs.includes(x))) {
      globalToks.push('CUE_CPU_CONFLICT');
    }
    if (t.gpuSigs.length && s.gpuSigs.length && !t.gpuSigs.some((x) => s.gpuSigs.includes(x))) {
      globalToks.push('CUE_GPU_CONFLICT');
    }
    if (!(t.cpuSigs.length || s.cpuSigs.length || o.cpuSigs.length)) {
      globalToks.push('CUE_NO_CPU_MODEL');
    }

    const tokenIds = [TRANSFORMER_TOKEN_TO_ID['[CLS]']];
    const segmentIds = [0];
    const debugTokens = ['[CLS]'];

    const segments = [
      [0, globalToks],
      [1, t.toks],
      [2, s.toks],
      [3, o.toks]
    ];

    for (const [segId, segToks] of segments) {
      for (const tok of segToks) {
        if (tokenIds.length >= maxLen) break;
        tokenIds.push(TRANSFORMER_TOKEN_TO_ID[tok] ?? TRANSFORMER_TOKEN_TO_ID['[UNK]']);
        segmentIds.push(segId);
        debugTokens.push(tok);
      }
    }

    while (tokenIds.length < maxLen) {
      tokenIds.push(TRANSFORMER_TOKEN_TO_ID['[PAD]']);
      segmentIds.push(0);
    }

    return {
      tokenIds: tokenIds.slice(0, maxLen),
      segmentIds: segmentIds.slice(0, maxLen),
      nativePrice,
      fairPriceNative,
      priceRub,
      fairPriceRub,
      priceRatio,
      usdToRub: Math.round(usdToRub * 10) / 10,
      currency,
      currencySymbol,
      debugTokens
    };
  }

  const api = {
    normalizeForHardware,
    normalizeForRussian,
    levenshteinDistance,
    fuzzyRatio,
    partialRatio,
    tokenSetRatio,
    extractHardwareProfile,
    compareModelLists,
    analyzeCardLocally,
    extractBestPriceFromText,
    detectCurrency,
    parsePriceToRub,
    estimateFairPriceRub,
    ratioToToken,
    extractMedianPriceRubFromDdg,
    encodeForTransformer
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.AntiXeonLocal = api;
  }
})(typeof self !== 'undefined' ? self : this);
