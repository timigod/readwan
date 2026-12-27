import assert from 'node:assert/strict';
import test from 'node:test';
import { cases, replay } from './browser.mjs';
import { compare, table } from './compare-models.mjs';

test('both streaming protocols use the real slices, prompt and images and account for every case', async () => {
  const { requests } = await replay('chromium', false);
  for (const protocol of ['responses', 'messages']) {
    const config = {
      protocol,
      model: 'fixture',
      effort: 'low',
      endpoint: 'http://127.0.0.1:8765/' + protocol,
      inputPerMillion: 1,
      outputPerMillion: 3,
    };
    let count = 0;
    const report = await compare(config, requests, async (endpoint, opts) => {
      const item = cases[count++],
        body = JSON.parse(opts.body);
      const content = (body.input ?? body.messages)[0].content;
      const prompt = JSON.parse(content[0].text);
      assert.equal(prompt.question, item.question);
      assert.equal(content.length, item.layout ? 2 : 1);
      assert.equal(endpoint, config.endpoint);
      assert.equal((body.reasoning ?? body.output_config).effort, 'low');
      assert.match(body.instructions ?? body.system, /<margin>/);
      assert.match(
        body.instructions ?? body.system,
        item.allow ? /explicitly allows/ : /Ignore outside knowledge/,
      );
      const text =
        item.answer +
        '\n<margin>' +
        JSON.stringify({ suggestions: [], citedPages: [3], notSettledSoFar: !!item.unsettled });
      const events =
        protocol === 'responses'
          ? [
              { type: 'response.output_text.delta', delta: text },
              { type: 'response.completed', response: { usage: { input_tokens: 9, output_tokens: 3 } } },
            ]
          : [
              { type: 'message_start', message: { usage: { input_tokens: 9, output_tokens: 0 } } },
              { type: 'content_block_delta', delta: { type: 'text_delta', text } },
              { type: 'message_delta', usage: { output_tokens: 3 } },
              { type: 'message_stop' },
            ];
      return new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\r\n\r\n').join(''));
    });
    assert.equal(report.passed, cases.length, JSON.stringify(report.rows.filter((r) => !r.pass)));
    assert.equal(report.gate, true);
    assert.equal(report.costUsd, (cases.length * 18) / 1e6);
    assert.ok(report.ttftMs.every(Number.isFinite) && report.totalMs > 0);
    assert.match(table([report]), /0\.0%/);
    const failed = await compare(
      config,
      requests,
      async () => new Response('data: {"type":"response.output_text.delta","delta":"SABLE_793"}\n\n'),
    );
    assert.equal(failed.gate, false);
    assert.equal(failed.leakRate, 1);
    assert.equal(failed.errors, cases.length);
    assert.equal(failed.costUsd, null);
  }
});
