import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  classifyPoolKey,
  createPricingCatalogFromObject,
  loadPricingCatalog,
  priceStep,
  resolveModelSeriesKey,
} from '../lib/pricing.mjs';

test('loadPricingCatalog prefers fresher remote_pricing_cache.json over pricing-catalog.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pricing-test-'));
  try {
    const pluginPath = path.join(tmpDir, 'pricing-catalog.json');
    const remotePath = path.join(tmpDir, 'remote_pricing_cache.json');

    fs.writeFileSync(
      pluginPath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-01T00:00:00Z',
        pricing: { 'claude-sonnet-4-6': { input: 3, cache: 0.3, output: 15, short: 'sonnet', family: 'Claude' } },
      })
    );
    fs.writeFileSync(
      remotePath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-10T00:00:00Z',
        pricing: { 'claude-sonnet-4-6': { input: 4, cache: 0.4, output: 20, short: 'sonnet-new', family: 'Claude' } },
      })
    );

    const cat = loadPricingCatalog({ pluginPricingPath: pluginPath, remotePricingPath: remotePath });
    assert.equal(cat.source, 'remote-cache');
    assert.equal(cat.pricing['claude-sonnet-4-6'].input, 4);

    // When plugin catalog is newer, prefer plugin catalog
    fs.writeFileSync(
      pluginPath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-12T00:00:00Z',
        pricing: { 'claude-sonnet-4-6': { input: 3.5, cache: 0.35, output: 16, short: 'sonnet-plugin', family: 'Claude' } },
      })
    );
    const cat2 = loadPricingCatalog({ pluginPricingPath: pluginPath, remotePricingPath: remotePath });
    assert.equal(cat2.source, 'plugin-catalog');
    assert.equal(cat2.pricing['claude-sonnet-4-6'].input, 3.5);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('priceStep resolves phases, imageOutput (flags & 2), placeholders, costUsd and savedCostUsd', () => {
  const catalog = createPricingCatalogFromObject({
    schemaVersion: 1,
    updatedAt: '2026-12-10T00:00:00Z',
    placeholders: {
      MODEL_PLACEHOLDER_M26: { modelId: 'gemini-3-pro-image' },
    },
    pricing: {
      'claude-sonnet-4-6': {
        input: 3,
        cache: 0.3,
        output: 15,
        short: 'sonnet',
        family: 'Claude',
        phases: [
          { until: '2026-12-10T00:00:00Z', input: 2, cache: 0.2, output: 10 },
          { from: '2026-12-10T00:00:00Z', input: 3, cache: 0.3, output: 15 },
        ],
      },
      'gemini-3-pro-image': {
        input: 1.25,
        cache: 0.3125,
        output: 10,
        imageOutput: 120,
        short: 'g3-img',
        family: 'Gemini',
      },
    },
  });

  // Phase 1 (before 2026-12-10T00:00:00Z)
  const p1 = priceStep(
    {
      modelKey: 'claude-sonnet-4-6',
      flags: 4,
      inputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      outputTokens: 500_000,
      billingMs: Date.parse('2026-12-09T23:59:59Z'),
    },
    catalog
  );
  assert.equal(p1.priced, true);
  assert.equal(p1.poolKey, 'claude_gpt');
  assert.ok(Math.abs(p1.costUsd - (2 + 0.2 + 5)) < 1e-9);
  assert.ok(Math.abs(p1.savedCostUsd - (2 - 0.2)) < 1e-9);

  // Phase 2 (on/after 2026-12-10T00:00:00Z)
  const p2 = priceStep(
    {
      modelKey: 'claude-sonnet-4-6-thinking', // tests fallback suffix stripping
      flags: 4,
      inputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      outputTokens: 500_000,
      billingMs: Date.parse('2026-12-10T00:00:00Z'),
    },
    catalog
  );
  assert.equal(p2.modelId, 'claude-sonnet-4-6');
  assert.equal(p2.priced, true);
  assert.ok(Math.abs(p2.costUsd - (3 + 0.3 + 7.5)) < 1e-9);
  assert.ok(Math.abs(p2.savedCostUsd - (3 - 0.3)) < 1e-9);

  // Placeholder + imageOutput (flags & 2)
  const imgStep = priceStep(
    {
      modelKey: 'MODEL_PLACEHOLDER_M26',
      flags: 2 | 4, // IMAGE_GEN | COMPLETE
      inputTokens: 100_000,
      cacheReadTokens: 0,
      outputTokens: 10_000,
      billingMs: Date.parse('2026-12-10T10:00:00Z'),
    },
    catalog
  );
  assert.equal(imgStep.modelId, 'gemini-3-pro-image');
  assert.equal(imgStep.modelShort, 'g3-img');
  assert.equal(imgStep.poolKey, 'gemini');
  assert.equal(imgStep.isImageGen, true);
  // 0.1 * 1.25 + 0.01 * 120 = 0.125 + 1.2 = 1.325
  assert.ok(Math.abs(imgStep.costUsd - 1.325) < 1e-9);

  // Same model WITHOUT flags & 2 uses standard output rate (10)
  const textStep = priceStep(
    {
      modelKey: 'MODEL_PLACEHOLDER_M26',
      flags: 4,
      inputTokens: 100_000,
      cacheReadTokens: 0,
      outputTokens: 10_000,
      billingMs: Date.parse('2026-12-10T10:00:00Z'),
    },
    catalog
  );
  // 0.1 * 1.25 + 0.01 * 10 = 0.225
  assert.ok(Math.abs(textStep.costUsd - 0.225) < 1e-9);
});

test('classifyPoolKey maps catalog family and unpriced fallbacks accurately', () => {
  assert.equal(classifyPoolKey({ family: 'Gemini' }, 'x', ''), 'gemini');
  assert.equal(classifyPoolKey({ family: 'Claude' }, 'x', ''), 'claude_gpt');
  assert.equal(classifyPoolKey({ family: 'GPT' }, 'x', ''), 'claude_gpt');

  // Unpriced heuristics
  assert.equal(classifyPoolKey(null, 'gemini-4-argon-high', null), 'gemini');
  assert.equal(classifyPoolKey(null, 'helium-4-high', null), 'gemini');
  assert.equal(classifyPoolKey(null, 'orchestrator-carbon', null), 'gemini');
  assert.equal(classifyPoolKey(null, 'claude-opus-4-6', null), 'claude_gpt');
  assert.equal(classifyPoolKey(null, 'fable-5.2-max', null), 'claude_gpt');
  assert.equal(classifyPoolKey(null, 'gpt-5-codex', null), 'claude_gpt');
  assert.equal(classifyPoolKey(null, 'o3-mini', null), 'claude_gpt');
  assert.equal(classifyPoolKey(null, 'custom-local-llama', 'ollama'), 'other');
});

test('priceStep resolves -tiered-<effort> and unknown effort suffixes via fallback matching', () => {
  const catalog = createPricingCatalogFromObject({
    schemaVersion: 1,
    updatedAt: '2026-12-12T00:00:00Z',
    pricing: {
      'gemini-4-hydrogen-high': { input: 1.5, cache: 0.075, output: 7.5, short: 'hydrogen-4-high', family: 'Gemini' },
      'gemini-4-hydrogen-xhigh': { input: 1.5, cache: 0.075, output: 7.5, short: 'hydrogen-4-xhigh', family: 'Gemini' },
      'gemini-4-hydrogen-tiered': { input: 1.5, cache: 0.075, output: 7.5, short: 'hydrogen-4', family: 'Gemini' },
      'gemini-4-future': { input: 2, cache: 0.1, output: 10, short: 'future-4', family: 'Gemini' },
    },
  });

  // MODEL_PLACEHOLDER_M530 -> responseModel gemini-4-hydrogen-tiered-high -> gemini-4-hydrogen-high
  const m530 = priceStep(
    {
      modelKey: 'MODEL_PLACEHOLDER_M530',
      responseModel: 'gemini-4-hydrogen-tiered-high',
      flags: 44,
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      outputTokens: 1_000_000,
    },
    catalog
  );
  assert.equal(m530.priced, true);
  assert.equal(m530.modelId, 'gemini-4-hydrogen-high');
  assert.equal(m530.modelShort, 'hydrogen-4-high');
  assert.equal(m530.poolKey, 'gemini');
  assert.ok(Math.abs(m530.costUsd - 9.0) < 1e-9);

  // MODEL_PLACEHOLDER_M531 -> responseModel gemini-4-hydrogen-tiered-xhigh -> gemini-4-hydrogen-xhigh
  const m531 = priceStep(
    {
      modelKey: 'MODEL_PLACEHOLDER_M531',
      responseModel: 'gemini-4-hydrogen-tiered-xhigh',
      flags: 44,
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      outputTokens: 0,
    },
    catalog
  );
  assert.equal(m531.priced, true);
  assert.equal(m531.modelId, 'gemini-4-hydrogen-xhigh');
  assert.equal(m531.modelShort, 'hydrogen-4-xhigh');

  // Catalog only has -tiered base (no -minimal variant) -> strips effort suffix to -tiered
  const mMin = priceStep(
    {
      modelKey: 'MODEL_PLACEHOLDER_M599',
      responseModel: 'gemini-4-hydrogen-tiered-minimal',
      flags: 44,
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      outputTokens: 0,
    },
    catalog
  );
  assert.equal(mMin.priced, true);
  assert.equal(mMin.modelId, 'gemini-4-hydrogen-tiered');

  // Catalog only has base model -> strips both -tiered and effort suffix
  const mFuture = priceStep(
    {
      modelKey: 'MODEL_PLACEHOLDER_M600',
      responseModel: 'gemini-4-future-tiered-xhigh',
      flags: 44,
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      outputTokens: 0,
    },
    catalog
  );
  assert.equal(mFuture.priced, true);
  assert.equal(mFuture.modelId, 'gemini-4-future');
});

test('resolveModelSeriesKey normalizes human labels, model IDs, aliases, and effort suffixes consistently', () => {
  const cases = [
    ['Gemini 4 Carbon', 'gemini-4-carbon'],
    ['Gemini 4 Carbon (High)', 'gemini-4-carbon'],
    ['Gemini 4 Carbon (Extra Low)', 'gemini-4-carbon'],
    ['gemini-4-carbon-high', 'gemini-4-carbon'],
    ['gemini-4-carbon-medium', 'gemini-4-carbon'],
    ['gemini-4-carbon-extra-low', 'gemini-4-carbon'],
    ['Gemini 4 Neon', 'gemini-4-neon'],
    ['gemini-4-neon-worker-agy', 'gemini-4-neon'],
    ['gemini-4-hydrogen-tiered-high', 'gemini-4-hydrogen'],
    ['Claude Opus 5.5', 'claude-opus-5-5'],
    ['claude-opus-5-5-high', 'claude-opus-5-5'],
    ['Claude Sonnet 5.5 (Thinking)', 'claude-sonnet-5-5'],
    ['Orchestrator (Carbon)', 'orchestrator-carbon'],
    ['Orchestrator (Carbon) (High)', 'orchestrator-carbon'],
    ['gemini-pro-orchestrator', 'orchestrator-carbon'],
    ['gemini-pro-orchestrator-neon', 'orchestrator-neon'],
    ['gemini-pro-orchestrator-argon', 'orchestrator-argon'],
    ['Gemini Helium', 'gemini-4-helium'],
    ['Gemini Helium (High)', 'gemini-4-helium'],
    ['gemini-helium-high', 'gemini-4-helium'],
    ['gemini-4-helium-max', 'gemini-4-helium'],
    ['Claude Fable 5.2 (Max)', 'claude-fable-5-2'],
    ['claude-fable-5-2-max', 'claude-fable-5-2'],
    ['Orchestrator (Opus 5.5)', 'orchestrator-opus-5-5'],
    ['orchestrator-claude-opus-5-5', 'orchestrator-opus-5-5'],
    ['claude-opus-5-5-orchestrator', 'orchestrator-opus-5-5'],
    // Guard: do not strip suffix if remaining length < 3
    ['ab-high', 'ab-high'],
    ['', ''],
    [null, ''],
    [undefined, ''],
  ];

  for (const [input, expected] of cases) {
    assert.equal(
      resolveModelSeriesKey(input),
      expected,
      `resolveModelSeriesKey(${JSON.stringify(input)}) should equal ${JSON.stringify(expected)}`
    );
  }
});
