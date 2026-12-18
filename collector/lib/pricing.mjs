import fs from 'node:fs';

const GEMINI_FALLBACK_RE =
  /gemini|orchestrator-(carbon|argon|neon)|(^|[^a-z])(carbon|argon|neon|hydrogen|helium|helix)/i;
const CLAUDE_GPT_FALLBACK_RE =
  /claude|opus|sonnet|haiku|fable|gpt|(^|[^a-z])o[134]-|openai|anthropic/i;

const TRAILING_MODE_PAREN_RE =
  /\s*\((?:extra[\s-]*low|xhigh|high|medium|low|minimal|max|thinking|preview|fast)\)\s*$/i;
const MODEL_SERIES_ALIASES = new Map([
  ['gemini-pro-orchestrator', 'orchestrator-carbon'],
  ['gemini-pro-orchestrator-neon', 'orchestrator-neon'],
  ['gemini-pro-orchestrator-argon', 'orchestrator-argon'],
  ['gemini-helium', 'gemini-4-helium'],
  ['orchestrator-claude-opus-5-5', 'orchestrator-opus-5-5'],
  ['claude-opus-5-5-orchestrator', 'orchestrator-opus-5-5'],
]);
const SERIES_SUFFIX_RE =
  /-(?:extra-low|tiered|xhigh|high|medium|low|minimal|max|thinking|preview|worker-agy)$/;

export function resolveModelSeriesKey(rawModelOrLabel) {
  if (rawModelOrLabel === null || rawModelOrLabel === undefined) return '';
  let s = String(rawModelOrLabel).trim();
  if (!s) return '';

  // (a) Strip trailing thinking/mode parenthetical suffix only (preserve "(Carbon)" in "Orchestrator (Carbon)")
  while (TRAILING_MODE_PAREN_RE.test(s)) {
    s = s.replace(TRAILING_MODE_PAREN_RE, '').trim();
  }

  // (b) Lowercase and replace non-[a-z0-9] runs (spaces, '.', '_', '(', ')', etc.) with single '-', trim '-'
  s = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!s) return '';

  // (c) Historical alias normalization
  const aliased = MODEL_SERIES_ALIASES.get(s);
  if (aliased) {
    s = aliased;
  }

  // (d) Iteratively strip trailing tier/mode suffixes when remaining length >= 3
  while (SERIES_SUFFIX_RE.test(s)) {
    const stripped = s.replace(SERIES_SUFFIX_RE, '');
    if (stripped.length < 3) break;
    s = stripped;
  }

  const postAliased = MODEL_SERIES_ALIASES.get(s);
  if (postAliased) {
    s = postAliased;
  }

  return s;
}

function readCatalogFile(filePath, sourceLabel) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== 1 ||
      !parsed.pricing ||
      typeof parsed.pricing !== 'object'
    ) {
      return null;
    }
    const updatedAtMs = typeof parsed.updatedAt === 'string'
      ? Date.parse(parsed.updatedAt)
      : typeof parsed.updatedAt === 'number'
        ? parsed.updatedAt
        : 0;
    return {
      schemaVersion: 1,
      updatedAt: parsed.updatedAt || null,
      updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
      pricing: parsed.pricing,
      placeholders:
        parsed.placeholders && typeof parsed.placeholders === 'object'
          ? parsed.placeholders
          : {},
      source: sourceLabel,
      path: filePath,
    };
  } catch {
    return null;
  }
}

function buildLookupIndex(catalog) {
  const pricingLower = new Map();
  for (const [key, entry] of Object.entries(catalog.pricing || {})) {
    if (entry && typeof entry === 'object') {
      const trimmedKey = key.trim().toLowerCase();
      if (trimmedKey) {
        pricingLower.set(trimmedKey, { canonicalId: trimmedKey, entry });
      }
    }
  }
  const placeholdersLower = new Map();
  for (const [key, entry] of Object.entries(catalog.placeholders || {})) {
    if (entry && typeof entry === 'object' && typeof entry.modelId === 'string') {
      const trimmedKey = key.trim().toLowerCase();
      const trimmedId = entry.modelId.trim();
      if (trimmedKey && trimmedId) {
        placeholdersLower.set(trimmedKey, trimmedId);
      }
    }
  }
  return {
    ...catalog,
    _pricingLower: pricingLower,
    _placeholdersLower: placeholdersLower,
  };
}

export function loadPricingCatalog({
  pluginPricingPath = null,
  remotePricingPath = null,
} = {}) {
  const pluginCat = readCatalogFile(pluginPricingPath, 'plugin-catalog');
  const remoteCat = readCatalogFile(remotePricingPath, 'remote-cache');

  let selected = null;
  if (pluginCat && remoteCat) {
    selected = remoteCat.updatedAtMs >= pluginCat.updatedAtMs ? remoteCat : pluginCat;
  } else {
    selected = remoteCat || pluginCat;
  }

  if (!selected) {
    return buildLookupIndex({
      schemaVersion: 1,
      updatedAt: null,
      updatedAtMs: 0,
      pricing: {},
      placeholders: {},
      source: 'none',
      path: null,
    });
  }

  return buildLookupIndex(selected);
}

export function createPricingCatalogFromObject(rawCatalog, source = 'inline') {
  const parsed = rawCatalog || {};
  return buildLookupIndex({
    schemaVersion: 1,
    updatedAt: parsed.updatedAt || null,
    updatedAtMs: parsed.updatedAt ? Date.parse(parsed.updatedAt) || 0 : 0,
    pricing: parsed.pricing || {},
    placeholders: parsed.placeholders || {},
    source,
    path: null,
  });
}

function lookupCandidate(raw, catalog) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  // Placeholder substitution (exact then case-insensitive)
  if (typeof catalog.placeholders?.[candidate]?.modelId === 'string' && catalog.placeholders[candidate].modelId.trim()) {
    candidate = catalog.placeholders[candidate].modelId.trim();
  } else {
    const ph = catalog._placeholdersLower?.get(candidate.toLowerCase());
    if (ph) candidate = ph;
  }

  const lower = candidate.trim().toLowerCase();
  const exact = catalog._pricingLower?.get(lower);
  if (exact) return exact;

  // Fallback suffix/infix stripping:
  // - version tags (@...), -tiered infix (e.g. gemini-4-hydrogen-tiered-high -> gemini-4-hydrogen-high),
  //   -thinking/-preview/-latest, 8-digit dates, and effort suffixes (-(xhigh|high|medium|low|minimal))
  const withoutAt = lower.replace(/@[0-9a-z._-]+$/, '');
  const withoutTiered = withoutAt.replace(/-tiered(?=-|$)/, '');
  const stripEffort = (s) => s.replace(/-(xhigh|high|medium|low|minimal)$/, '');
  const variants = [
    withoutAt,
    withoutTiered,
    lower.replace(/-(thinking|preview|latest)$/, ''),
    lower.replace(/-\d{8}$/, ''),
    lower.replace(/-(thinking|preview|latest)-\d{8}$/, ''),
    lower.replace(/-\d{8}-(thinking|preview)$/, ''),
    lower.replace(/-(thinking|preview)$/, '').replace(/-(thinking|preview)$/, ''),
    stripEffort(withoutAt),
    stripEffort(withoutTiered),
    stripEffort(withoutTiered).replace(/-(thinking|preview|latest)$/, ''),
  ];

  for (const variant of variants) {
    if (!variant || variant === lower) continue;
    const hit = catalog._pricingLower?.get(variant);
    if (hit) return hit;
  }

  return { canonicalId: lower.slice(0, 128) || 'unknown', entry: null };
}

export function normalizeModelId(rawModelKey, rawResponseModel, catalog) {
  const primary = lookupCandidate(rawModelKey, catalog);
  if (primary?.entry) return primary;

  if (rawResponseModel && rawResponseModel !== rawModelKey) {
    const secondary = lookupCandidate(rawResponseModel, catalog);
    if (secondary?.entry) return secondary;
    if (!primary && secondary) return secondary;
  }

  if (primary) return primary;
  return { canonicalId: 'unknown', entry: null };
}

export function resolveEffectiveRate(entry, billingMs) {
  if (!entry || typeof entry !== 'object') return null;

  let matchedPhase = null;
  if (Array.isArray(entry.phases) && Number.isFinite(billingMs)) {
    for (const phase of entry.phases) {
      if (!phase || typeof phase !== 'object') continue;
      const fromMs = phase.from ? Date.parse(phase.from) : -Infinity;
      const untilMs = phase.until ? Date.parse(phase.until) : Infinity;
      const validFrom = Number.isFinite(fromMs) ? fromMs : -Infinity;
      const validUntil = Number.isFinite(untilMs) ? untilMs : Infinity;
      if (billingMs >= validFrom && billingMs < validUntil) {
        matchedPhase = phase;
        break;
      }
    }
  }

  const source = matchedPhase || entry;
  return {
    input: Number.isFinite(Number(source.input)) ? Number(source.input) : Number(entry.input) || 0,
    cache: Number.isFinite(Number(source.cache)) ? Number(source.cache) : Number(entry.cache) || 0,
    output: Number.isFinite(Number(source.output)) ? Number(source.output) : Number(entry.output) || 0,
    imageOutput:
      Number.isFinite(Number(source.imageOutput)) && Number(source.imageOutput) > 0
        ? Number(source.imageOutput)
        : Number.isFinite(Number(entry.imageOutput)) && Number(entry.imageOutput) > 0
          ? Number(entry.imageOutput)
          : 0,
  };
}

export function classifyPoolKey(entry, modelId, apiProvider) {
  const family = String(entry?.family ?? '').trim().toLowerCase();
  if (family === 'gemini') return 'gemini';
  if (family === 'claude' || family === 'gpt' || family === 'claude & gpt' || family === 'anthropic' || family === 'openai') {
    return 'claude_gpt';
  }

  const hint = `${modelId || ''} ${apiProvider || ''}`;
  if (GEMINI_FALLBACK_RE.test(hint)) return 'gemini';
  if (CLAUDE_GPT_FALLBACK_RE.test(hint)) return 'claude_gpt';
  return 'other';
}

export function priceStep(step, catalog) {
  const { canonicalId, entry } = normalizeModelId(
    step.modelKey,
    step.responseModel,
    catalog
  );
  const poolKey = classifyPoolKey(entry, canonicalId, step.apiProvider);

  const inputTokens = Math.max(0, Math.floor(Number(step.inputTokens) || 0));
  const cacheReadTokens = Math.max(0, Math.floor(Number(step.cacheReadTokens) || 0));
  const outputTokens = Math.max(0, Math.floor(Number(step.outputTokens) || 0));
  const flags = Number(step.flags) || 0;
  const isImageGen = (flags & 2) !== 0;

  let costUsd = 0;
  let savedCostUsd = 0;
  let priced = false;

  if (entry) {
    const rate = resolveEffectiveRate(entry, step.billingMs);
    if (rate) {
      const outRate = isImageGen && rate.imageOutput > 0 ? rate.imageOutput : rate.output;
      costUsd =
        (inputTokens / 1e6) * rate.input +
        (cacheReadTokens / 1e6) * rate.cache +
        (outputTokens / 1e6) * outRate;
      savedCostUsd = (cacheReadTokens / 1e6) * Math.max(0, rate.input - rate.cache);
      priced = true;
    }
  }

  const clampedModelId = String(canonicalId || 'unknown').trim().slice(0, 128) || 'unknown';
  const entryShort = typeof entry?.short === 'string' ? entry.short.trim() : '';
  const displayShort = typeof step.modelDisplayName === 'string' ? step.modelDisplayName.trim() : '';
  const rawShort = entryShort || (clampedModelId === 'unknown' ? displayShort : '') || clampedModelId;
  const modelShort = String(rawShort || 'unknown').trim().slice(0, 64) || 'unknown';

  return {
    modelId: clampedModelId,
    modelShort,
    poolKey,
    costUsd: Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0,
    savedCostUsd: Number.isFinite(savedCostUsd) && savedCostUsd > 0 ? savedCostUsd : 0,
    priced,
    isImageGen,
  };
}
