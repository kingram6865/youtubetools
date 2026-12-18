import { spawn } from 'node:child_process';

const DEFAULT_MAIL_COMMAND = '/usr/bin/mail';
const DEFAULT_RECIPIENT = 'kingram';
const DEFAULT_TIMEOUT = 10000;

export function createNotificationService({
  recipient = DEFAULT_RECIPIENT,
  mailCommand = DEFAULT_MAIL_COMMAND,
  timeout = DEFAULT_TIMEOUT,
  spawnProcess = spawn
} = {}) {
  if (typeof recipient !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.@+-]*$/.test(recipient)) {
    throw new TypeError('Invalid notification recipient');
  }

  if (!Number.isInteger(timeout) || timeout < 1) throw new TypeError('Invalid notification timeout');

  function sendMail(subject, message) {
    if (typeof subject !== 'string' || !subject.trim() || /[\r\n]/.test(subject)) {
      return Promise.reject(new TypeError('Invalid notification subject'));
    }

    if (typeof message !== 'string') return Promise.reject(new TypeError('Invalid notification message'));

    return new Promise((resolve, reject) => {
      const child = spawnProcess(mailCommand, ['-s', subject, recipient], {
        stdio: ['pipe', 'ignore', 'pipe'],
        shell: false
      });

      let stderr = '';

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('Mail notification timed out'));
      }, timeout);

      function fail(error) {
        clearTimeout(timer);
        reject(error);
      }

      child.stderr.on('data', chunk => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });

      child.on('error', fail);
      child.stdin.on('error', fail);

      child.on('close', code => {
        clearTimeout(timer);

        if (code === 0) return resolve({ success: true });

        reject(new Error(`Mail notification failed with exit code ${code}: ${stderr.trim()}`));
      });

      child.stdin.end(message);
    });
  }

  return Object.freeze({ sendMail });
}
