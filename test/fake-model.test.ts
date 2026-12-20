import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crewModel } from '../src/crew.ts';
import { FAKE_ANSWER, FAKE_MODEL, startFakeModel } from '../src/fake-model.ts';

test('the fake model answers Omega chat completions with fixed text and nothing else', async () => {
  const fake = await startFakeModel();
  try {
    const model = crewModel({ OMEGA_BASE_URL: fake.url, OMEGA_MODEL: FAKE_MODEL });
    assert.ok(model);
    const response = await model.generate({ messages: [{ role: 'user', content: 'diagnose' }] } as never);
    assert.equal(response.content, FAKE_ANSWER);
    assert.doesNotMatch(FAKE_ANSWER, /\d/);
    assert.equal((await fetch(`${fake.url}/models`)).status, 404);
  } finally {
    await fake.close();
  }
});
