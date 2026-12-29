import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWord, lemmatize } from '../src/dictionary/lemmatize.ts';

test('normalizes selection edges without joining words or dropping marks', () => {
  for (const [input, expected] of [
    ['  «“ＡＨＡＢ’S!”»  ', "ahab's"],
    ['‘’crowʼs‘', "crow's"],
    ['1-2!', '1-2'],
    ['“Try‑works!”', 'try-works'],
    ['…Á.á?', 'á.á'],
    [' ...水?  ', '水'],
    ['«किताबें»', 'किताबें'],
    ['The Red Sea', 'the red sea'],
    ['---', ''],
    ['a', 'a'],
    ['1', '1'],
  ])
    assert.equal(normalizeWord(input), expected, input);
  assert.deepEqual(lemmatize('   '), []);
  assert.deepEqual(lemmatize('Ahab’s'), ["ahab's", 'ahab']);
  assert.deepEqual(lemmatize("sailor's-eye"), ["sailor's-eye", 'eye', "sailor's", "sailor'"]);
});

test('ordered inflection, compound, irregular and single-character fallbacks', () => {
  for (const [input, ...expected] of [
    ['Try-works', 'try-works', 'try-work', 'works', 'work', 'try'],
    ['well-read-men', 'well-read-men', 'well-read-man', 'men', 'man', 'well', 'read'],
    ['Harpooneers', 'harpooneers', 'harpooneer'],
    ['palpitated', 'palpitated', 'palpitat', 'palpitate'],
    ['flibbing', 'flibbing', 'flib', 'flibb', 'flibbe'],
    ['flippzziest', 'flippzziest','flippzzy','flippzzi','flippzzie'],
    ['flippzzier', 'flippzzier','flippzzy','flippzzi','flippzzie'],
    ['zoed', 'zoed','zo','zoe'],
    ['zied', 'zied','zy','zi','zie'],
    ['zoes', 'zoes','zo','zoe'],
    ['running', 'running', 'run'],
    ['runs', 'runs', 'run'],
    ['shouted', 'shouted', 'shout', 'shoute'],
    ['bigger', 'bigger', 'big'],
    ['quickest', 'quickest', 'quick', 'quicke'],
    ['happiest', 'happiest', 'happy'],
    ['happier', 'happier', 'happy'],
    ['cried', 'cried', 'cry'],
    ['flies', 'flies', 'fly', 'flie'],
    ['boxes', 'boxes', 'box', 'boxe'],
    ['children', 'children', 'child'],
    ['better', 'better', 'good','well'],
    ['went', 'went', 'go'],
    ['worst', 'worst', 'bad'],
    ['fishes', 'fishes', 'fish'],
    ['passes', 'passes', 'pass', 'passe'],
    ['buzzes', 'buzzes', 'buzz', 'buzze'],
    ['echoes', 'echoes', 'echo'],
    ['watches', 'watches', 'watch', 'watche'],
    ['aer', 'aer', 'a', 'ae'],
    ['ing', 'ing'],
    ['singing', 'singing', 'sing', 'singe'],
    ['studiesx', 'studiesx'],
    ['boxesx', 'boxesx'],
    ['oddlyed', 'oddlyed', 'oddly', 'oddlye'],
    ['東京湾', '東京湾', '東', '京', '湾'],
    ['さクラ', 'さクラ', 'さ', 'ク', 'ラ'],
    ['한국', '한국', '한', '국'],
    ['東京a', '東京a'],
    ['a東京', 'a東京'],
    ['a東京b', 'a東京b'],
    ['𠮷野', '𠮷野', '𠮷', '野'],
  ])
    assert.deepEqual(lemmatize(input), expected, input);
});

test('irregular forms lead with the dictionary spelling after the exact hit', () => {
  for (const group of [
    'be am is are was were been',
    'have has had',
    'do did done',
    'go went gone',
    'run ran',
    'see saw seen',
    'say said',
    'come came',
    'make made',
    'take took taken',
    'think thought',
    'know knew known',
    'write wrote written',
    'speak spoke spoken',
    'give gave given',
    'bring brought',
    'find found',
    'catch caught',
    'feel felt',
    'stand stood',
    'hold held',
    'lie lay lain lying',
    'lead led',
    'child children',
    'man men',
    'woman women',
    'mouse mice',
    'foot feet',
    'tooth teeth',
    'goose geese',
    'person people',
    'ox oxen',
    'leaf leaves',
    'knife knives',
    'life lives',
    'good better best',
    'bad worse worst',
    'far farther farthest',
    'die dying',
    'tie tying',
  ]) {
    const [lemma, ...forms] = group.split(' ');
    for (const form of forms) assert.equal(lemmatize(form)[1], lemma, form);
  }
});
