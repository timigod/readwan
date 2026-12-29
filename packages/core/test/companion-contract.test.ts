import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultFriendsModel, filterSafeHistory, validateSafePageCitations } from '../companion-contract.ts';

test('filterSafeHistory drops spoiler-bearing turns and turns past current horizon when safe', () => {
  const history = [
    { question: 'q1', answer: 'a1', pastLimit: false, evidenceFraction: 0.2 },
    { question: 'q2', answer: 'a2', pastLimit: true, evidenceFraction: 0.2 },
    { question: 'q3', answer: 'a3', pastLimit: false, evidenceFraction: 0.5 },
    { question: 'q4', answer: 'a4', pastLimit: false, evidenceFraction: 0.5 + 1e-6 },
    { question: 'q5', answer: 'a5', pastLimit: false, evidenceFraction: 0.5 + 2e-6 },
  ];
  const safe = filterSafeHistory(history, 'through_here', 0.5);
  assert.deepEqual(
    safe.map((t) => t.question),
    ['q1', 'q3', 'q4'],
  );
  const all = filterSafeHistory(history, 'spoilers_allowed', 0.5);
  assert.equal(all.length, 5);
  assert.notEqual(all, history);
});

test('validateSafePageCitations strips non-integers, pages below 1, and future pages when safe', () => {
  assert.deepEqual(
    validateSafePageCitations([0, -3, 1.5, 1, 11, 112, 113, 540], 112, 'through_here'),
    [1, 11, 112],
  );
  assert.deepEqual(validateSafePageCitations([0, 11, 113, 540], 112, 'spoilers_allowed'), [11, 113, 540]);
});

test('defaultFriendsModel picks one step below the owner model preferring vision, with safe fallbacks', () => {
  assert.equal(defaultFriendsModel([], 'a'), null);
  const full = [
    { id: 'max', supportsVision: true },
    { id: 'text-only', supportsVision: false },
    { id: 'plus-vision', supportsVision: true },
    { id: 'mini', supportsVision: false },
  ];
  assert.equal(defaultFriendsModel(full, 'max'), 'plus-vision');
  assert.equal(defaultFriendsModel(full, 'plus-vision'), 'mini');
  assert.equal(defaultFriendsModel(full, 'mini'), 'mini');
  assert.equal(
    defaultFriendsModel(
      [
        { id: 'first-text', supportsVision: false },
        { id: 'second-vision', supportsVision: true },
      ],
      'unknown',
    ),
    'first-text',
  );
  assert.equal(defaultFriendsModel([{ id: 'only', supportsVision: false }], 'only'), 'only');
});
