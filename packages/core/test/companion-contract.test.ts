import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import {
  defaultFriendsModel,
  detectSpoilerDirective,
  filterSafeHistory,
  resolveTurnScope,
  validateSafePageCitations,
} from '../companion-contract.ts';

test('detectSpoilerDirective honors negations first, accepts clear opt-ins, and ignores ambiguous questions', () => {
  assert.equal(detectSpoilerDirective('   '), 'none');
  for (const safe of [
    'No spoiler please',
    'No spoilers!',
    'Explain this without spoiler',
    'Explain without spoilers',
    "Please don't spoil it",
    'Do not spoil the ending',
    'Never spoil this',
    'Keep it spoiler-free',
    'Stop spoilers now',
    'Keep spoilers off',
    'I read this before, no spoilers for my friend',
  ]) {
    assert.equal(detectSpoilerDirective(safe), 'keep_safe', safe);
  }
  for (const allow of [
    "I don't mind spoilers, just tell me",
    'I don\u2019t mind spoilers',
    'I don\u2018t mind spoilers',
    'I do not mind spoilers',
    "Don't mind spoiler",
    'Spoilers are fine',
    'Spoilers fine',
    'Spoilers ok',
    'Spoilers okay',
    'Spoilers allowed',
    'Allow spoilers',
    'Turn on spoilers',
    'Give me spoilers',
    'Show me spoilers',
    'Spoil it for me',
    'Spoil me',
    'Spoil the ending',
    'Tell me the ending',
    "I've read this before",
    'I am rereading',
    'I am re-reading',
    '  ALLOW   SPOILERS!!!  ',
  ]) {
    assert.equal(detectSpoilerDirective(allow), 'allow', allow);
  }
  for (const neutral of [
    'Does he die?',
    'Who is Queequeg?',
    'What does spoiler mean on a car?',
    'nospoilers',
    'spoilme',
    'spoilers2',
  ]) {
    assert.equal(detectSpoilerDirective(neutral), 'none', neutral);
  }
});

test('a refusal restores the limit even after consent, and explicit consent still works', () => {
  const cases: Record<string, string[]> = JSON.parse(
    readFileSync(new URL('./spoiler-cases.json', import.meta.url), 'utf8'),
  );
  for (const [directive, messages] of Object.entries(cases)) {
    for (const message of messages) {
      assert.equal(detectSpoilerDirective(message), directive, message);
      for (const scope of ['through_here', 'spoilers_allowed'] as const) {
        const expected = directive === 'none' ? scope : directive === 'allow' ? 'spoilers_allowed' : 'through_here';
        assert.deepEqual(resolveTurnScope(scope, message), { scope: expected, changed: scope !== expected });
      }
    }
  }
});

test('resolveTurnScope flips scope only when reader message requests a change', () => {
  assert.deepEqual(resolveTurnScope('through_here', "I don't mind spoilers, tell me"), {
    scope: 'spoilers_allowed',
    changed: true,
  });
  assert.deepEqual(resolveTurnScope('spoilers_allowed', "I don't mind spoilers"), {
    scope: 'spoilers_allowed',
    changed: false,
  });
  assert.deepEqual(resolveTurnScope('spoilers_allowed', 'No spoilers going forward'), {
    scope: 'through_here',
    changed: true,
  });
  assert.deepEqual(resolveTurnScope('through_here', 'No spoilers'), {
    scope: 'through_here',
    changed: false,
  });
  assert.deepEqual(resolveTurnScope('through_here', 'Who is he?'), {
    scope: 'through_here',
    changed: false,
  });
  for (const quoted of [
    'Wait, spoilers allowed?',
    "What does the button say, 'Allow spoilers'?",
  ]) {
    assert.deepEqual(resolveTurnScope('through_here', quoted), {
      scope: 'through_here',
      changed: false,
    });
  }
});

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
  assert.deepEqual(validateSafePageCitations([0, -3, 1.5, 1, 11, 112, 113, 540], 112, 'through_here'), [
    1, 11, 112,
  ]);
  assert.deepEqual(validateSafePageCitations([0, 11, 113, 540], 112, 'spoilers_allowed'), [
    11, 113, 540,
  ]);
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
  assert.equal(
    defaultFriendsModel([{ id: 'only', supportsVision: false }], 'only'),
    'only',
  );
});
