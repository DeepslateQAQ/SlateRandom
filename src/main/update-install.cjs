'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const HELPER = 'SlateRandom.Updater.exe';

// The running updater cannot replace or remove its own executable on Windows.
// After relaunch, clean only that file in the designated temporary directory.
async function cleanPreviousUpdater(name) {
  if (!/^SlateRandom-update-[a-zA-Z0-9]{6}$/.test(name)) return;
  const directory = path.join(os.tmpdir(), name);
  if (!(await fs.lstat(directory)).isDirectory()) return;
  await fs.rm(path.join(directory, HELPER), { force: true, maxRetries: 3, retryDelay: 250 });
  await fs.rmdir(directory);
}

// A staged helper checks the archive while the app is still usable. It must
// receive explicit approval on stdin AND observe this PID exit before swapping.
async function launchInstaller(download, signal, { run = spawn, resources = process.resourcesPath } = {}) {
  const { directory, zipPath, sha256 } = download;
  const helper = path.join(directory, HELPER);
  try {
    await fs.copyFile(path.join(resources, 'windows', HELPER), helper, fs.constants.COPYFILE_EXCL);
    signal.throwIfAborted();
    const child = run(helper, [String(process.pid), process.execPath, zipPath, sha256, process.arch], {
      cwd: directory, detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
    });
    await new Promise((resolve, reject) => {
      let output = '', details = '', approving = false, settled = false;
      const timeout = setTimeout(() => fail(Error('更新程序准备超时，请稍后重试。')), 120000);
      const cancel = () => { if (!approving) fail(Error('已取消更新。')); };
      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        if (error) { child.stdin.destroy(); reject(error); }
        else resolve();
      }
      function fail(error) { finish(error || Error(details.trim() || '更新程序未能启动。')); }
      child.once('error', fail);
      child.once('close', () => fail());
      child.stdin.once('error', fail);
      child.stderr.setEncoding('utf8').on('data', chunk => { if (details.length < 2048) details += chunk; });
      child.stdout.setEncoding('utf8').on('data', chunk => {
        if (settled || approving) return;
        output += chunk;
        if (output.length > 16) return fail(Error('更新程序返回了无效的响应。'));
        if (!output.includes('\n')) return;
        if (output.trim() !== 'READY') return fail();
        approving = true;
        child.stdin.end('INSTALL\n', error => finish(error));
      });
      signal.addEventListener('abort', cancel, { once: true });
    });
  } catch (error) {
    // The directory was just created by the downloader. Never recurse into an
    // arbitrary path from a renderer, manifest, or command-line argument.
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    throw error;
  }
}

module.exports = { launchInstaller, cleanPreviousUpdater };
