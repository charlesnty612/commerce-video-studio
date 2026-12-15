import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

async function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  await rename(tmp, filePath);
}

async function safeReadJson(filePath, fallback) {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function safeProjectFilename(id) {
  return `${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}.json`;
}

function toIndexEntry(p) {
  return {
    id: p.id,
    title: p.title || '',
    sceneId: p.sceneId || '',
    targetPlatform: p.targetPlatform || 'douyin',
    campaignId: p.campaignId || null,
    createdAt: p.createdAt || null,
    updatedAt: p.updatedAt || null,
  };
}

/**
 * v3.3 持久化存储：
 * - 项目升级为「分片索引 + 单项目独立 JSON 文件」（projects-index.json + projects/<id>.json），
 *   单项目读写 O(1)，支撑千级项目平滑扩展，同时自动向后兼容并迁移旧版 projects.json。
 * - 任务、批次、自定义模板、资产继续原子写入，零外部依赖。
 */
export function createStore(dataDir) {
  const legacyProjectsPath = join(dataDir, 'projects.json');
  const projectsIndexPath = join(dataDir, 'projects-index.json');
  const projectsDir = join(dataDir, 'projects');
  const jobsPath = join(dataDir, 'jobs.json');
  const templatesPath = join(dataDir, 'custom-templates.json');
  const assetsPath = join(dataDir, 'assets.json');
  const batchesPath = join(dataDir, 'batches.json');

  let writeLock = Promise.resolve();
  let migrated = false;
  let migrationPromise = null;

  function serialized(fn) {
    const next = writeLock.then(fn, fn);
    writeLock = next.then(() => {}, () => {});
    return next;
  }

  async function ensureDir() {
    await mkdir(dataDir, { recursive: true });
    await mkdir(projectsDir, { recursive: true });
  }

  async function ensureShardedProjectsMigrated() {
    if (migrated) return;
    if (!migrationPromise) {
      migrationPromise = (async () => {
        const existingIndex = await safeReadJson(projectsIndexPath, null);
        if (Array.isArray(existingIndex)) {
          migrated = true;
          return;
        }
        const legacyList = await safeReadJson(legacyProjectsPath, null);
        if (Array.isArray(legacyList) && legacyList.length) {
          await ensureDir();
          const index = [];
          for (const proj of legacyList) {
            if (!proj?.id) continue;
            await atomicWriteJson(join(projectsDir, safeProjectFilename(proj.id)), proj);
            index.push(toIndexEntry(proj));
          }
          await atomicWriteJson(projectsIndexPath, index);
        }
        migrated = true;
      })().finally(() => {
        migrationPromise = null;
      });
    }
    await migrationPromise;
  }

  async function readProjectIndex() {
    await ensureShardedProjectsMigrated();
    const index = await safeReadJson(projectsIndexPath, []);
    return Array.isArray(index) ? index : [];
  }

  async function listProjects() {
    const index = await readProjectIndex();
    if (!index.length) return [];
    const loaded = await Promise.all(
      index.map((entry) => safeReadJson(join(projectsDir, safeProjectFilename(entry.id)), null)),
    );
    return loaded.filter(Boolean);
  }

  async function getProject(id) {
    await ensureShardedProjectsMigrated();
    if (!id) return null;
    return safeReadJson(join(projectsDir, safeProjectFilename(id)), null);
  }

  async function saveProject(project) {
    return serialized(async () => {
      await ensureDir();
      await ensureShardedProjectsMigrated();
      const now = new Date().toISOString();
      const next = { ...project, updatedAt: now };
      if (!next.createdAt) next.createdAt = now;
      await atomicWriteJson(join(projectsDir, safeProjectFilename(next.id)), next);

      const index = await readProjectIndex();
      const entry = toIndexEntry(next);
      const idx = index.findIndex((p) => p.id === next.id);
      if (idx >= 0) index[idx] = entry;
      else index.unshift(entry);
      await atomicWriteJson(projectsIndexPath, index);
      return next;
    });
  }

  async function updateProject(id, updater) {
    return serialized(async () => {
      await ensureDir();
      await ensureShardedProjectsMigrated();
      const cur = await safeReadJson(join(projectsDir, safeProjectFilename(id)), null);
      if (!cur) return null;
      const updated = {
        ...updater(cur),
        id,
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteJson(join(projectsDir, safeProjectFilename(id)), updated);

      const index = await readProjectIndex();
      const entry = toIndexEntry(updated);
      const idx = index.findIndex((p) => p.id === id);
      if (idx >= 0) index[idx] = entry;
      else index.unshift(entry);
      await atomicWriteJson(projectsIndexPath, index);
      return updated;
    });
  }

  async function deleteProject(id) {
    return serialized(async () => {
      await ensureDir();
      await ensureShardedProjectsMigrated();
      const index = await readProjectIndex();
      const next = index.filter((p) => p.id !== id);
      const existed = next.length !== index.length;
      if (existed) {
        await atomicWriteJson(projectsIndexPath, next);
      }
      await unlink(join(projectsDir, safeProjectFilename(id))).catch(() => {});
      return existed;
    });
  }

  function getStorageInfo() {
    return {
      mode: 'sharded_json',
      projectsDir,
      projectsIndexPath,
    };
  }

  async function listJobs() {
    const list = await safeReadJson(jobsPath, []);
    return Array.isArray(list) ? list : [];
  }

  async function getJob(id) {
    const list = await listJobs();
    return list.find((j) => j.id === id) ?? null;
  }

  async function saveJob(job) {
    return serialized(async () => {
      await ensureDir();
      const list = await listJobs();
      const now = new Date().toISOString();
      const next = { ...job, updatedAt: now };
      if (!next.createdAt) next.createdAt = now;
      const idx = list.findIndex((j) => j.id === next.id);
      if (idx >= 0) {
        list[idx] = next;
      } else {
        list.unshift(next);
      }
      await atomicWriteJson(jobsPath, list.slice(0, 120));
      return next;
    });
  }

  async function updateJob(id, patch) {
    return serialized(async () => {
      await ensureDir();
      const list = await listJobs();
      const idx = list.findIndex((j) => j.id === id);
      if (idx < 0) return null;
      const next = { ...list[idx], ...patch, id, updatedAt: new Date().toISOString() };
      list[idx] = next;
      await atomicWriteJson(jobsPath, list);
      return next;
    });
  }

  async function listCustomTemplates() {
    const list = await safeReadJson(templatesPath, []);
    return Array.isArray(list) ? list : [];
  }

  async function saveCustomTemplate(tpl) {
    return serialized(async () => {
      await ensureDir();
      const list = await listCustomTemplates();
      const next = { ...tpl, own: true, createdAt: tpl.createdAt || new Date().toISOString() };
      const idx = list.findIndex((t) => t.id === next.id);
      if (idx >= 0) list[idx] = next;
      else list.unshift(next);
      await atomicWriteJson(templatesPath, list);
      return next;
    });
  }

  async function deleteCustomTemplate(id) {
    return serialized(async () => {
      await ensureDir();
      const list = await listCustomTemplates();
      const next = list.filter((t) => t.id !== id);
      await atomicWriteJson(templatesPath, next);
      return next.length !== list.length;
    });
  }

  async function listAssets(type = '') {
    const list = await safeReadJson(assetsPath, []);
    const arr = Array.isArray(list) ? list : [];
    if (!type) return arr;
    return arr.filter((a) => a.type === type);
  }

  async function getAsset(id) {
    const list = await listAssets();
    return list.find((a) => a.id === id) ?? null;
  }

  async function saveAsset(asset) {
    return serialized(async () => {
      await ensureDir();
      const list = await listAssets();
      const now = new Date().toISOString();
      const next = {
        ...asset,
        updatedAt: now,
        createdAt: asset.createdAt || now,
      };
      const idx = list.findIndex((a) => a.id === next.id);
      if (idx >= 0) list[idx] = next;
      else list.unshift(next);
      await atomicWriteJson(assetsPath, list);
      return next;
    });
  }

  async function deleteAsset(id) {
    return serialized(async () => {
      await ensureDir();
      const list = await listAssets();
      const next = list.filter((a) => a.id !== id);
      await atomicWriteJson(assetsPath, next);
      return next.length !== list.length;
    });
  }

  async function listBatches() {
    const list = await safeReadJson(batchesPath, []);
    return Array.isArray(list) ? list : [];
  }

  async function getBatch(id) {
    const list = await listBatches();
    return list.find((b) => b.id === id) ?? null;
  }

  async function saveBatch(batch) {
    return serialized(async () => {
      await ensureDir();
      const list = await listBatches();
      const now = new Date().toISOString();
      const next = { ...batch, updatedAt: now, createdAt: batch.createdAt || now };
      const idx = list.findIndex((b) => b.id === next.id);
      if (idx >= 0) list[idx] = next;
      else list.unshift(next);
      await atomicWriteJson(batchesPath, list.slice(0, 60));
      return next;
    });
  }

  async function updateBatch(id, updater) {
    return serialized(async () => {
      await ensureDir();
      const list = await listBatches();
      const idx = list.findIndex((b) => b.id === id);
      if (idx < 0) return null;
      const patch = typeof updater === 'function' ? updater(list[idx]) : { ...list[idx], ...updater };
      const next = { ...patch, id, updatedAt: new Date().toISOString() };
      list[idx] = next;
      await atomicWriteJson(batchesPath, list);
      return next;
    });
  }

  return {
    getStorageInfo,
    listProjects,
    getProject,
    saveProject,
    updateProject,
    deleteProject,
    listJobs,
    getJob,
    saveJob,
    updateJob,
    listCustomTemplates,
    saveCustomTemplate,
    deleteCustomTemplate,
    listAssets,
    getAsset,
    saveAsset,
    deleteAsset,
    listBatches,
    getBatch,
    saveBatch,
    updateBatch,
  };
}
