import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rewriteCSS } from '../../../../packages/foliate-fork/css.js';

const rewrite = async (css: string) => {
  const asked: string[] = [];
  const result = await rewriteCSS(css, async (address: string) => {
    asked.push(address);
    return address.startsWith('ok') ? `blob:${address}` : null;
  });
  return { asked, result };
};

test('every address is replaced, and a refused one becomes invalid', async () => {
  const { asked, result } = await rewrite(`a { background: url(ok.png) } b { background: URL( "ok 2.png" ) } c { background: url('https://evil.example/x.png') }`);
  assert.deepEqual(asked, ['ok.png', 'ok 2.png', 'https://evil.example/x.png']);
  assert.equal(result, `a { background: url("blob:ok.png") } b { background: url("blob:ok 2.png") } c { background: url("about:invalid") }`);
});

test('imports are replaced in both spellings', async () => {
  const { asked, result } = await rewrite(`@import "ok.css"; @import 'evil.css' print; @IMPORT url(ok2.css); @import url("evil2.css");`);
  assert.deepEqual([...asked].sort(), ['evil.css', 'evil2.css', 'ok.css', 'ok2.css']);
  assert.equal(result, `@import "blob:ok.css"; @import "about:invalid" print; @IMPORT url("blob:ok2.css"); @import url("about:invalid");`);
});

test('escapes, comments and quotes cannot hide an address', async () => {
  const hidden: Array<[string, string[]]> = [
    ['a { background: u\\72l(evil.png) }', ['evil.png']],
    ['a { background: u\\000072 l(evil.png) }', ['evil.png']],
    ['a { background: u\\72\r\nl(evil.png) }', ['evil.png']],
    ['a { background: \\75\\72\\6c(evil.png) }', ['evil.png']],
    ['a { background: \\55RL(evil.png) }', ['evil.png']],
    ['a { background: u\\rl(evil.png) }', ['evil.png']],
    ['@import/**/"evil.css";', ['evil.css']],
    ['@import/* a "quote */"evil.css";', ['evil.css']],
    ['@\\69mport "evil.css";', ['evil.css']],
    [`a { background: url("it's.png") }`, ["it's.png"]],
    ['a { background: url("a)b.png") }', ['a)b.png']],
    [`a { background: url('a\\'b.png') }`, ["a\\'b.png"]],
  ];
  for (const [css, expected] of hidden) {
    const { asked, result } = await rewrite(css);
    assert.deepEqual(asked, expected, css);
    assert.match(result, /about:invalid/, css);
  }
});

test('a comment is not CSS, and a string that looks like a comment is not a comment', async () => {
  assert.equal((await rewrite('a { color: red /* url(x.png) */ }')).result, 'a { color: red   }');
  assert.deepEqual(await rewrite('/* one */a { color: red }/* url(two.png) */'), { asked: [], result: ' a { color: red } ' });
  assert.equal((await rewrite('a { color: red } /* never closed url(x.png)')).result, 'a { color: red }  ');
  assert.equal((await rewrite('a::before { content: "/* kept */" }')).result, 'a::before { content: "/* kept */" }');
  assert.equal((await rewrite(`a::before { content: '/* it\\'s kept */' }`)).result, `a::before { content: '/* it\\'s kept */' }`);
});

test('escapes that matter to a class name stay as they are', async () => {
  for (const css of ['.\\31 a { color: red }', '.sm\\:flex { color: red }', '.a\\/b { color: red }', '.\\00003a x { color: red }', '.\\7b x { color: red }']) {
    assert.equal((await rewrite(css)).result, css);
  }
});

test('strings in an image-set are addresses, except in type()', async () => {
  const { asked, result } = await rewrite(`a { background: image-set("ok.png" type("image/png") 1x, 'evil.png' 2x, url("ok3.png") 3x) }`);
  assert.deepEqual([...asked].sort(), ['evil.png', 'ok.png', 'ok3.png']);
  assert.equal(result, `a { background: image-set("blob:ok.png" type("image/png") 1x, "about:invalid" 2x, url("blob:ok3.png") 3x) }`);
  assert.deepEqual((await rewrite('a { background: -webkit-image-set("evil.png" 1x) } b::after { content: "text" }')).asked, ['evil.png']);
});

test('addresses that were already replaced are left alone', async () => {
  const css = 'a { background: url("blob:x") } b { background: url(about:invalid) }';
  assert.deepEqual(await rewrite(css), { asked: [], result: css });
  assert.deepEqual((await rewrite('a { background: url(evil-blob:x) }')).asked, ['evil-blob:x']);
});

test('a stylesheet without addresses is unchanged', async () => {
  const css = 'p { margin: 0 } .curl(x) { color: red }';
  assert.deepEqual(await rewrite(css), { asked: [], result: css });
});
