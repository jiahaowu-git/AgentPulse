/**
 * 定价表与成本估算的单元测试。
 *
 * 运行：npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { COST_BASIS, estimateCost, normalizeModel, priceFor } from '../server/collectors/pricing.js';

test('normalizeModel 去掉厂商前缀并转小写', () => {
  assert.equal(normalizeModel('Anthropic/Claude-Sonnet-4-5'), 'claude-sonnet-4-5');
  assert.equal(normalizeModel('  GPT-5  '), 'gpt-5');
  assert.equal(normalizeModel(''), '');
});

test('priceFor 长键优先：gpt-6.2-sol 不会被 gpt-6 抢走', () => {
  const price = priceFor('gpt-6.2-sol');
  assert.ok(price, '应当命中价格');
  assert.equal(price.matched, 'gpt-6.2-sol');
});

test('priceFor 未知模型返回 null（绝不猜价）', () => {
  assert.equal(priceFor('some-unreleased-model-x'), null);
});

test('estimateCost 按四类 token 分别计价', () => {
  const usage = { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 };
  const result = estimateCost(usage, 'minimax-m3.1-flash');
  assert.equal(result.basis, COST_BASIS.CALCULATED);
  // input 0.15 + output 0.6 = 0.75
  assert.ok(Math.abs(result.usd - 0.75) < 1e-9, `期望 0.75，实际 ${result.usd}`);
});

test('estimateCost 无定价标记为 unpriced 且金额为 0', () => {
  const result = estimateCost({ input: 1e6, output: 1e6 }, 'totally-unknown-model');
  assert.equal(result.basis, COST_BASIS.UNPRICED);
  assert.equal(result.usd, 0);
});
