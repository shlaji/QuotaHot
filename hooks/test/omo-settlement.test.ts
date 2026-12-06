import assert from 'node:assert/strict';
import { test } from 'node:test';
import { omoRecoveryFixture } from './omo-recovery-fixture.js';

test('OmO recovers and resumes after final quota failure without agent_before_settle', async (t) => {
  const state = omoRecoveryFixture(t);
  const session = state.session('blocked-by-quota');

  const { pending } = await session.begin('agent_settled');
  assert.equal(state.children.length, 1, 'agent_settled must start the quota check even without the earlier event');
  state.children[0]?.finish({ outcome: 'switched', switched: true, latestData: true });
  assert.equal(await pending, undefined, 'the settled event does not return an inline continuation');
  await state.flush();

  assert.equal(session.reloads(), 1);
  assert.equal(session.modelResets(), 1);
  assert.deepEqual(state.messages, ['blocked-by-quota']);
  await state.advance(60_000);
  assert.equal(state.children.length, 1);
  assert.deepEqual(state.messages, ['blocked-by-quota']);
});

test('OmO does not repeat a quota check when agent_settled follows agent_before_settle', async (t) => {
  const state = omoRecoveryFixture(t);
  const session = state.session('already-waiting');
  await session.fail({ outcome: 'no_candidate', latestData: true });

  await session.settle('agent_settled');

  assert.equal(state.children.length, 1);
  assert.deepEqual(state.messages, []);
});

test('OmO settlement recovery keeps waiting when no account is available yet', async (t) => {
  const state = omoRecoveryFixture(t);
  const session = state.session('wait-after-settle');
  const { pending } = await session.begin('agent_settled');
  assert.equal(state.children.length, 1);
  state.children[0]?.finish({ outcome: 'network_error', latestData: false });
  await pending;

  await state.advance(5_000);
  assert.equal(state.children.length, 2);
  state.children[1]?.finish({ outcome: 'available', resume: true, latestData: true });
  await state.flush();
  assert.deepEqual(state.messages, ['wait-after-settle']);
});

test('OmO does not resume after a session abort while settlement recovery is checking quota', async (t) => {
  const state = omoRecoveryFixture(t);
  const session = state.session('aborted-after-settle');
  const { pending } = await session.begin('agent_settled');
  assert.equal(state.children.length, 1);

  await session.abort();

  await pending;
  await state.advance(600_000);
  assert.equal(state.children[0]?.killed(), true);
  assert.equal(state.children.length, 1);
  assert.equal(session.reloads(), 0);
  assert.deepEqual(state.messages, []);
});
