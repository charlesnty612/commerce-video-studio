import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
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

/**
 * Persistent JSON store for projects, jobs, batches, and custom templates inside `context.dataDir`.
 */
export function createStore(dataDir) {
  const projectsPath = join(dataDir, 'projects.json');
  const jobsPath = join(dataDir, 'jobs.json');
  const templatesPath = join(dataDir, 'custom-templates.json');
  const assetsPath = join(dataDir, 'assets.json');
  const batchesPath = join(dataDir, 'batches.json');

  let writeLock = Promise.resolve();
  function serialized(fn) {
    const next = writeLock.then(fn, fn);
    writeLock = next.then(() => {}, () => {});
    return next;
  }

  async function ensureDir() {
    await mkdir(dataDir, { recursive: true });
  }

  async function listProjects() {
    const list = await safeReadJson(projectsPath, []);
    return Array.isArray(list) ? list : [];
  }

  async function getProject(id) {
    const list = await listProjects();
    return list.find((p) => p.id === id) ?? null;
  }

  async function saveProject(project) {
    return serialized(async () => {
      await ensureDir();
      const list = await listProjects();
      const now = new Date().toISOString();
      const next = { ...project, updatedAt: now };
      if (!next.createdAt) next.createdAt = now;
      const idx = list.findIndex((p) => p.id === next.id);
      if (idx >= 0) {
        list[idx] = next;
      } else {
        list.unshift(next);
      }
      await atomicWriteJson(projectsPath, list);
      return next;
    });
  }

  async function updateProject(id, updater) {
    return serialized(async () => {
      await ensureDir();
      const list = await listProjects();
      const idx = list.findIndex((p) => p.id === id);
      if (idx < 0) return null;
      const updated = {
        ...updater(list[idx]),
        id,
        updatedAt: new Date().toISOString(),
      };
      list[idx] = updated;
      await atomicWriteJson(projectsPath, list);
      return updated;
    });
  }

  async function deleteProject(id) {
    return serialized(async () => {
      await ensureDir();
      const list = await listProjects();
      const next = list.filter((p) => p.id !== id);
      await atomicWriteJson(projectsPath, next);
      return next.length !== list.length;
    });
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
