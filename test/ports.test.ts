import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { PREFERRED_PORTS, RANDOM_PORT_RANGE, pickFreePort, portCandidates } from '../src/ports.js';

const bindPort = (port: number, host = '127.0.0.1'): Promise<net.Server> =>
  new Promise((resolveServer, reject) => {
    const srv = net.createServer().on('error', reject);
    srv.listen({ port, host, exclusive: true }, () => resolveServer(srv));
  });

test('the candidate order is 44088, 8787, then a random draw', () => {
  assert.deepEqual(PREFERRED_PORTS, [44088, 8787]);
  assert.deepEqual(portCandidates(undefined, undefined), [44088, 8787, null]);
  // A configured port keeps its position first, the rest follow.
  assert.deepEqual(portCandidates(undefined, 8787), [8787, 44088, null]);
});

test('an explicit --port is a single candidate: collision is an error, not a move', () => {
  assert.deepEqual(portCandidates(12345, undefined), [12345]);
});

test('the random range is private, unassigned and large', () => {
  assert.ok(RANDOM_PORT_RANGE.min >= 40000, 'the floor keeps it out of the well-known range');
  assert.ok(RANDOM_PORT_RANGE.max <= 49999, 'the ceiling stays in the IANA dynamic/private range');
});

test('the first free candidate wins; a busy one falls through', async () => {
  // Occupy 44088 so the first candidate must fall to 8787.
  const blocker = await bindPort(44088);
  try {
    const bound = await pickFreePort([44088, 8787, null], '127.0.0.1');
    // If 8787 is also busy on this machine the random slot picks it up;
    // what we must assert is that 44088 itself was not returned.
    assert.notEqual(bound, 44088, 'a busy port is not returned');
    assert.ok(bound == null || bound === 8787 || (bound >= RANDOM_PORT_RANGE.min && bound <= RANDOM_PORT_RANGE.max));
  } finally {
    blocker.close();
  }
});

test('an explicitly named port that is busy comes back null (no fallback)', async () => {
  const blocker = await bindPort(44088);
  try {
    assert.equal(await pickFreePort([44088], '127.0.0.1'), null, 'a single-candidate list has no move to make');
  } finally {
    blocker.close();
  }
});

test('the random slot is drawn when every named port is busy', async () => {
  const a = await bindPort(44088);
  // 8787 may already be busy on the developer machine; occupy it too so the
  // test is deterministic.
  const b = await bindPort(8787).catch(() => null);
  try {
    const bound = await pickFreePort([44088, 8787, null], '127.0.0.1');
    assert.ok(bound != null, 'a private draw must succeed');
    assert.ok(bound >= RANDOM_PORT_RANGE.min && bound <= RANDOM_PORT_RANGE.max, `draw ${bound} is inside the range`);
    assert.notEqual(bound, 44088);
  } finally {
    a.close();
    if (b) b.close();
  }
});

test('all named candidates busy and no random slot yields null', async () => {
  const a = await bindPort(44088);
  const b = await bindPort(8787).catch(() => null);
  try {
    assert.equal(await pickFreePort([44088, 8787], '127.0.0.1'), null);
  } finally {
    a.close();
    if (b) b.close();
  }
});
