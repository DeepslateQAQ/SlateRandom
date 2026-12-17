<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { SOURCES } from '../../shared/updates.mjs';
import type { UpdateInfo, UpdateProgress } from '../desktop/types';
import { BrowserFilePort } from '../platform/browser';
import type { BinaryDownload } from '../platform/ports';
import { checkLiteUpdate, downloadLiteUpdate, readUpdateSource, rememberUpdateSource, type LiteUpdate } from '../platform/updates';

const props = defineProps<{ version: string; busy: boolean; recoveryRequired: boolean }>();
const desktop = window.slateDesktop;
const updates = desktop?.updates;
const source = ref(readUpdateSource());
const release = shallowRef<UpdateInfo | LiteUpdate>();
const file = shallowRef<BinaryDownload>();
const progress = shallowRef<UpdateProgress>();
const pending = ref<'checking' | 'downloading'>();
const cancelling = ref(false);
const restarting = ref(false);
const error = ref('');
const notice = ref('');
let active: AbortController | undefined;

const blocked = computed(() => {
  if (desktop?.data?.preview) return '预览窗口无法更新，请在正式主窗口中检查更新。';
  if (desktop && (!updates || desktop.role !== 'main')) return '当前窗口不支持更新。';
  if (props.recoveryRequired) return '请先到「数据」页恢复全部数据，再检查更新。';
  if (props.busy) return '请等当前操作完成后再更新。';
  if (restarting.value) return '更新已就绪，岩选即将重启。';
  return '';
});
const status = computed(() => {
  if (cancelling.value) return '正在取消…';
  if (blocked.value) return blocked.value;
  if (pending.value === 'checking') return '正在检查更新…';
  const info = release.value;
  if (!info) return '';
  if (info.available) return `发现新版本 ${info.version}（${(info.size / 1048576).toFixed(1)} MiB），当前版本 ${props.version}。`;
  if (info.version === props.version) return `当前已是最新版本 ${info.version}。`;
  return `当前版本 ${props.version} 高于更新源中的 ${info.version}，无需更新。`;
});

function describeError(reason: unknown): string {
  const message = reason instanceof Error ? reason.message.replace(/^Error invoking remote method 'slate:update-\w+': (?:Error: )?/, '') : '';
  return /[\u4e00-\u9fff]/.test(message) ? message : '更新失败，请重试或更换更新源。';
}

function reset() {
  release.value = undefined;
  file.value = undefined;
  error.value = notice.value = '';
}

// Keep the operation locked until the cancelled IPC call also settles. A late
// result, even after switching back to the same mirror, cannot enable install.
async function run(kind: 'checking' | 'downloading', work: (signal: AbortSignal) => Promise<void>) {
  if (blocked.value || active) return;
  const task = new AbortController();
  active = task;
  pending.value = kind;
  error.value = notice.value = '';
  try { await work(task.signal); }
  catch (reason) {
    if (task.signal.aborted) return;
    const message = describeError(reason);
    if (message.includes('已取消')) notice.value = message;
    else error.value = message;
  } finally {
    active = undefined;
    pending.value = progress.value = undefined;
    cancelling.value = false;
  }
}

function cancel() {
  const task = active;
  if (!task || task.signal.aborted) return;
  cancelling.value = true;
  task.abort();
  if (pending.value === 'downloading') notice.value = '已取消下载。';
  updates?.cancel().catch(reason => {
    if (active === task) error.value = describeError(reason);
  });
}

watch(source, value => {
  cancel();
  reset();
  rememberUpdateSource(value);
}, { flush: 'sync' });
watch(blocked, reason => { if (reason && !restarting.value) cancel(); }, { flush: 'sync' });
onBeforeUnmount(cancel);

function check() {
  return run('checking', async signal => {
    reset();
    const result = updates ? await updates.check(source.value) : await checkLiteUpdate(source.value, props.version, signal);
    if (!signal.aborted) release.value = result;
  });
}

function download() {
  const info = release.value;
  if (!info?.available) return;
  return run('downloading', async signal => {
    progress.value = { received: 0, total: info.size };
    const report = (next: UpdateProgress) => { if (active?.signal === signal && !signal.aborted) progress.value = next; };
    if (updates) {
      const unsubscribe = updates.onProgress(report);
      try {
        await updates.install(source.value, info.version);
        restarting.value = true;
      } finally { unsubscribe(); }
    } else if ('asset' in info) {
      const verified = await downloadLiteUpdate(source.value, info, signal, report);
      if (!signal.aborted) {
        file.value = verified;
        notice.value = '文件校验通过，可以保存新版 HTML。';
      }
    }
  });
}

function saveLite() {
  if (!file.value || blocked.value || active) return;
  error.value = '';
  try {
    new BrowserFilePort().save(file.value);
    notice.value = `已请求浏览器保存 ${file.value.name}，请查看下载记录。`;
    file.value = undefined;
  } catch { error.value = '浏览器无法保存文件，请再次尝试或从官方发布页下载。'; }
}
</script>

<template>
  <article class="settings-info-section update-panel" aria-labelledby="updateTitle">
    <div class="update-row">
      <h3 id="updateTitle">软件更新</h3>
      <div class="update-controls">
        <label class="update-source">更新源
          <select id="updateSourceInput" v-model="source" :disabled="!!blocked || pending === 'downloading'">
            <option v-for="item in SOURCES" :key="item" :value="item">{{ item === 'github' ? 'GitHub 直连' : item }}</option>
          </select>
        </label>
        <button id="checkUpdateBtn" type="button" class="btn btn-plain" :disabled="!!blocked || !!pending" @click="check">
          {{ error && !release ? '重试' : release ? '重新检查' : '检查更新' }}
        </button>
      </div>
    </div>
    <div class="update-row" v-show="status || notice">
      <div id="updateStatus" role="status" aria-atomic="true">
        <p v-if="status">{{ status }}</p>
        <p v-if="notice && !pending && !blocked">{{ notice }}</p>
      </div>
      <button v-if="progress" id="cancelUpdateBtn" type="button" class="btn btn-plain" :disabled="cancelling" @click="cancel">取消下载</button>
      <button v-else-if="file" id="saveLiteUpdateBtn" type="button" class="btn btn-primary" :disabled="!!blocked" @click="saveLite">保存 HTML</button>
      <button v-else-if="release?.available && !restarting" id="installUpdateBtn" type="button" class="btn btn-primary" :disabled="!!blocked" @click="download">
        <span class="icon material-icon" aria-hidden="true">download</span>{{ desktop ? '下载并安装' : '下载 Lite 版' }}
      </button>
    </div>
    <div v-if="progress" class="update-progress">
      <progress id="updateProgress" aria-label="下载进度" :value="progress.received" :max="progress.total"></progress>
      <span>{{ Math.floor(100 * progress.received / progress.total) }}%</span>
    </div>
    <p v-if="error" id="updateError" class="error-message" role="alert">{{ error }}</p>
    <p v-if="!desktop && error">也可以前往 <a id="updateReleaseLink" href="https://github.com/DeepslateQAQ/SlateRandom/releases/latest"
      target="_blank" rel="noopener noreferrer">GitHub 官方发布页</a>，手动下载 SlateRandom-Lite.html。</p>
    <p v-if="!desktop && (release?.available || error)">换用新文件前，请在「数据」页选「导出全部」，再到新版中选「恢复全部」。</p>
    <details v-if="release?.notes" :open="release.available">
      <summary>更新说明</summary>
      <p id="updateNotes" tabindex="0">{{ release.notes }}</p>
    </details>
  </article>
</template>

<style scoped>
.update-panel { overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.update-row, .update-controls, .update-source, .update-progress { display: flex; align-items: center; gap: 8px 12px; }
.update-row, .update-controls { flex-wrap: wrap; justify-content: space-between; }
.update-row + .update-row, .update-progress, details { margin-top: 12px; }
.update-controls { min-width: 0; }
.update-source { flex: 1 1 auto; min-width: 0; margin: 0; white-space: nowrap; }
.update-source select { min-width: 0; width: auto; flex: 1; margin: 0; border: 1px solid var(--settings-line-strong); }
.update-row .btn { min-width: 100px; }
#updateStatus { flex: 1 1 230px; }
#updateStatus p:first-child { margin: 0; color: var(--settings-text); }
.update-progress, details { font-size: 12px; color: var(--settings-muted); }
progress { flex: 1; min-width: 0; height: 10px; accent-color: var(--accent); }
summary { width: fit-content; padding: 6px 0; cursor: pointer; }
a, summary { color: var(--settings-text); }
#updateNotes { white-space: pre-wrap; max-height: 12em; overflow-y: auto; user-select: text; margin-top: 0; }
@media (max-width: 520px) {
  .update-controls, .update-row .btn { width: 100%; }
}
</style>
