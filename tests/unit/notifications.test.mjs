import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createNotificationService } from '../../services/notifications.mjs';

function createMockProcess({ exitCode = 0, error = null, stderr = '', hang = false } = {}) {
  const calls = [];

  function spawnProcess(command, args, options) {
    const child = new EventEmitter();

    child.stdin = new EventEmitter();
    child.stderr = new EventEmitter();

    const call = { command, args, options, message: null, killed: false };

    calls.push(call);

    child.kill = () => {
      call.killed = true;
      return true;
    };

    child.stdin.end = message => {
      call.message = message;

      if (hang) return;

      queueMicrotask(() => {
        if (error) return child.emit('error', error);
        if (stderr) child.stderr.emit('data', Buffer.from(stderr));

        child.emit('close', exitCode);
      });
    };

    return child;
  }

  return { spawnProcess, calls };
}

test('sends mail using the configured local mail executable', async () => {
  const { spawnProcess, calls } = createMockProcess();
  const notifications = createNotificationService({ spawnProcess });

  const result = await notifications.sendMail('IP changed', 'Public IP notification');

  assert.equal(result.success, true);
  assert.equal(calls[0].command, '/usr/bin/mail');
  assert.deepEqual(calls[0].args, ['-s', 'IP changed', 'kingram']);
  assert.equal(calls[0].message, 'Public IP notification');
  assert.equal(calls[0].options.shell, false);
});

test('supports a configurable notification recipient', async () => {
  const { spawnProcess, calls } = createMockProcess();
  const notifications = createNotificationService({ spawnProcess, recipient: 'administrator' });

  await notifications.sendMail('IP changed', 'Notification');

  assert.equal(calls[0].args[2], 'administrator');
});

test('rejects an invalid recipient', () => {
  assert.throws(() => createNotificationService({ recipient: '-invalid' }), /invalid notification recipient/i);
});

test('rejects a notification subject containing newline characters', async () => {
  const notifications = createNotificationService();

  await assert.rejects(() => notifications.sendMail('Invalid\nSubject', 'Message'), /invalid notification subject/i);
});

test('rejects unsuccessful mail command execution', async () => {
  const { spawnProcess } = createMockProcess({ exitCode: 1, stderr: 'Mail delivery failed' });
  const notifications = createNotificationService({ spawnProcess });

  await assert.rejects(() => notifications.sendMail('IP changed', 'Message'), /exit code 1/i);
});

test('handles an unavailable mail executable', async () => {
  const { spawnProcess } = createMockProcess({ error: new Error('ENOENT') });
  const notifications = createNotificationService({ spawnProcess });

  await assert.rejects(() => notifications.sendMail('IP changed', 'Message'), /ENOENT/);
});

test('terminates a mail command that exceeds its timeout', async () => {
  const { spawnProcess, calls } = createMockProcess({ hang: true });
  const notifications = createNotificationService({ spawnProcess, timeout: 10 });

  await assert.rejects(() => notifications.sendMail('IP changed', 'Message'), /timed out/i);

  assert.equal(calls[0].killed, true);
});
