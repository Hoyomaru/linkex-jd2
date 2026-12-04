import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planKeyed } from '../src/shared/reconcile.ts';

const e = (key: string, sig: string) => ({ key, sig });

test('同じキーで中身の印も同じなら使い回し、違えば作り直す', () => {
  const plan = planKeyed([e('a', '1'), e('b', '1'), e('c', '1')], [e('a', '1'), e('b', '2'), e('c', '1')]);
  assert.deepEqual(plan.steps, [
    { key: 'a', reuse: true },
    { key: 'b', reuse: false },
    { key: 'c', reuse: true },
  ]);
  // 作り直す b の古い要素は捨てる
  assert.deepEqual(plan.drop, ['b']);
});

test('並びが変わっても使い回し、無くなったキーは捨てる', () => {
  const plan = planKeyed([e('a', '1'), e('b', '1'), e('c', '1')], [e('c', '1'), e('a', '1'), e('d', '1')]);
  assert.deepEqual(plan.steps, [
    { key: 'c', reuse: true },
    { key: 'a', reuse: true },
    { key: 'd', reuse: false },
  ]);
  assert.deepEqual(plan.drop, ['b']);
});

test('空から、空へ', () => {
  assert.deepEqual(planKeyed([], [e('a', '1')]), { steps: [{ key: 'a', reuse: false }], drop: [] });
  assert.deepEqual(planKeyed([e('a', '1')], []), { steps: [], drop: ['a'] });
});

test('新しい側に同じキーが2つあれば、2つ目は作り直す（前の要素は1つしか使えない）', () => {
  const plan = planKeyed([e('a', '1')], [e('a', '1'), e('a', '1')]);
  assert.deepEqual(plan.steps, [
    { key: 'a', reuse: true },
    { key: 'a', reuse: false },
  ]);
});
