import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const RETRYABLE_FS_CODES = ['EPERM', 'EBUSY', 'EACCES'];

/** Windows 上文件被短暂占用时（杀毒扫描、并发句柄）对可重试错误码稍作退避；其它错误或超过 5 次重试返回 false。 */
async function waitForFsRetry(err, attempt) {
  if (attempt >= 5 || !RETRYABLE_FS_CODES.includes(err?.code)) return false;
  await new Promise((resolve) => { setTimeout(resolve, 20 * (attempt + 1)); });
  return true;
}

async function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  // Windows 上 rename 覆盖已有文件偶尔会因杀毒扫描或并发句柄报 EPERM / EBUSY / EACCES，短暂重试即可恢复。
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tmp, filePath);
      return;
    } catch (err) {
      if (!(await waitForFsRetry(err, attempt))) {
        await unlink(tmp).catch(() => {});
        throw err;
      }
    }
  }
}

/** 读取文本文件：仅 ENOENT 视为不存在并返回 null；EPERM/EBUSY/EACCES 重试后仍失败则抛错，不能误判为不存在。 */
async function readTextFile(filePath) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFile(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      if (!(await waitForFsRetry(err, attempt))) throw err;
    }
  }
}

/** 读取目录项：仅 ENOENT 视为空目录，其它错误按可重试规则处理后抛出。 */
async function readDirNames(dirPath) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readdir(dirPath);
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      if (!(await waitForFsRetry(err, attempt))) throw err;
    }
  }
}

/** 删除文件：仅忽略 ENOENT，EPERM/EBUSY/EACCES 重试后仍失败则抛出。 */
async function unlinkWithRetry(filePath) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await unlink(filePath);
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if (!(await waitForFsRetry(err, attempt))) throw err;
    }
  }
}

/** 读取 JSON：只有文件不存在或解析失败才返回 fallback，瞬时锁错误必须抛出，避免把索引当成空数据。 */
async function safeReadJson(filePath, fallback) {
  const raw = await readTextFile(filePath);
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** 区分「文件不存在」「文件损坏」与读取错误，避免误判；非 ENOENT 的读取错误直接抛出。 */
async function readJsonFile(filePath) {
  const raw = await readTextFile(filePath);
  if (raw === null) return { exists: false, value: null };
  try {
    return { exists: true, value: JSON.parse(raw) };
  } catch {
    return { exists: true, value: null };
  }
}

function sanitizeProjectId(id) {
  return String(id).replace(/[^A-Za-z0-9_-]/g, '_');
}

function projectIdHash10(id) {
  return createHash('sha256').update(String(id)).digest('hex').slice(0, 10);
}

/**
 * 规范分片文件名：清洗前缀（截断 80 字符）+ '-' + sha256 前 10 位 + '.json'，所有 id 统一带哈希。
 * 不同 id 的规范文件名从结构上不会相同，无需搬迁或唯一文件名。
 */
function safeProjectFilename(id) {
  const str = String(id);
  return `${sanitizeProjectId(str).slice(0, 80)}-${projectIdHash10(str)}.json`;
}

/** 旧规则分片文件名（清洗后直接加 .json）：仅用于读取回退和清理，绝不再写入。 */
function safeLegacyProjectFilename(id) {
  return `${sanitizeProjectId(id)}.json`;
}

function isProjectRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && typeof value.id === 'string' && value.id.length > 0;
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

  /** 迁移/重建完成后把旧版 projects.json 归档为 .migrated，保留备份且避免下次启动再次当作数据源。 */
  async function archiveLegacyProjects() {
    const archived = `${legacyProjectsPath}.migrated`;
    try {
      await rename(legacyProjectsPath, archived);
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      // Windows 下目标备份已存在时 rename 可能失败：覆盖旧备份后重试
      await unlink(archived).catch(() => {});
      await rename(legacyProjectsPath, archived).catch(() => {});
    }
  }

  /** 读取分片：规范分片存在即以其为准（损坏或属于他 id 时返回 null，绝不回退旧规则分片）；仅规范分片不存在（ENOENT）时才回退旧规则文件名，且只有文件内 id 与请求 id 严格相等才采纳。 */
  async function readProjectShard(id) {
    if (id === null || id === undefined || id === '') return null;
    const canonicalName = safeProjectFilename(id);
    const canonical = await readJsonFile(join(projectsDir, canonicalName));
    if (canonical.exists) {
      // 规范分片存在即以其为准：损坏或不属于该 id 时返回 null，绝不回退旧规则分片（避免陈旧版本复活）
      return isProjectRecord(canonical.value) && canonical.value.id === id ? canonical.value : null;
    }
    const legacyName = safeLegacyProjectFilename(id);
    if (legacyName === canonicalName) return null;
    const legacy = await readJsonFile(join(projectsDir, legacyName));
    return isProjectRecord(legacy.value) && legacy.value.id === id ? legacy.value : null;
  }

  /** 把损坏/非记录文件改名为 <name>.orphan 保留原内容（覆盖旧备份）。 */
  async function moveToOrphan(filePath) {
    const orphanPath = `${filePath}.orphan`;
    try {
      await rename(filePath, orphanPath);
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      // Windows 下目标 .orphan 已存在时 rename 可能失败：覆盖旧备份后重试
      await unlink(orphanPath).catch(() => {});
      await rename(filePath, orphanPath);
    }
  }

  /**
   * 写入规范分片（规范文件名始终带 id 哈希，不同 id 不会共享同一路径）：
   * - 全部读取与冲突判断都在任何改名或写入之前完成：先读规范分片，再读旧规则分片；
   * - 目标已是别的 id 的合法记录（哈希碰撞）：直接抛错拒绝写入，没有任何读写副作用；
   * - 旧规则分片读取错误（如 EISDIR/EBUSY）：直接抛出，此时规范分片尚未被改名，不留半成功状态；
   * - 所有读取成功后：目标损坏或非记录则改名为 .orphan 保留原内容，再原子写入规范分片；
   * - 提交后仅对归属当前 id 的旧规则分片做 best-effort 清理（读取已不再回退旧规则分片）。
   */
  async function writeProjectShard(id, data) {
    const canonicalName = safeProjectFilename(id);
    const canonicalPath = join(projectsDir, canonicalName);
    const existing = await readJsonFile(canonicalPath);
    // 目标已是别的 id 的合法记录（哈希碰撞）：抛错拒绝写入（无任何副作用）
    if (existing.exists && isProjectRecord(existing.value) && existing.value.id !== id) {
      throw new Error(`项目分片文件名冲突：${canonicalName} 已属于项目 ${existing.value.id}`);
    }
    const legacyName = safeLegacyProjectFilename(id);
    const legacyPath = legacyName === canonicalName ? '' : join(projectsDir, legacyName);
    // 旧规则分片读取/归属判断同样在任何改名或写入之前完成：读取错误直接抛出，不留下半成功状态
    let ownedLegacy = false;
    if (legacyPath) {
      const legacy = await readJsonFile(legacyPath);
      ownedLegacy = isProjectRecord(legacy.value) && legacy.value.id === id;
    }
    // 所有读取成功后，才执行改名/写入
    if (existing.exists && !isProjectRecord(existing.value)) {
      await moveToOrphan(canonicalPath);
    }
    await atomicWriteJson(canonicalPath, data);
    if (ownedLegacy) {
      // 规范分片已提交，读取不再回退旧规则分片；清理失败最多残留一份读不到的旧数据
      await unlinkWithRetry(legacyPath).catch(() => {});
    }
  }

  /**
   * 删除指定 id 的分片：
   * - 先完成全部读取与归属判断（只读），再执行任何 unlink：旧规则路径或规范路径任一读取失败
   *   （EISDIR/EBUSY/EACCES 等）都会直接抛错，不触碰任何分片；
   * - 归属规则：旧规则文件名只在合法记录且 id 严格相等时删除，损坏/不属于该 id 的文件一律保留；
   *   规范文件名在合法记录且 id 严格相等，或文件损坏/非记录时删除；
   * - 删除顺序为先旧后新：旧分片删除失败（unlink 只忽略 ENOENT，重试后仍失败则抛错）时规范分片尚未删除，
   *   读取仍返回最新版本、不回退旧数据；若旧分片已删除但规范分片删除失败，则旧分片已被移除的边界如实保留
   *   （规范分片仍为最新记录，调用方索引不会改写）。
   * 返回是否实际删除了分片。
   */
  async function removeProjectShardFiles(id) {
    let removed = false;
    const canonicalName = safeProjectFilename(id);
    const legacyName = safeLegacyProjectFilename(id);
    const canonicalPath = join(projectsDir, canonicalName);
    const legacyPath = legacyName === canonicalName ? '' : join(projectsDir, legacyName);
    // 先完成全部读取与归属判断，再执行任何删除：任一读取失败（EISDIR/EBUSY/EACCES）都不会触碰另一个分片
    let ownedLegacy = false;
    if (legacyPath) {
      const legacy = await readJsonFile(legacyPath);
      ownedLegacy = isProjectRecord(legacy.value) && legacy.value.id === id;
    }
    const canonical = await readJsonFile(canonicalPath);
    const canonicalDeletable = canonical.exists && (!isProjectRecord(canonical.value) || canonical.value.id === id);
    // 删除顺序保持「先旧后新」：旧分片删除失败时规范分片仍在，读取仍返回最新版本，不回退旧数据
    if (ownedLegacy) {
      await unlinkWithRetry(legacyPath);
      removed = true;
    }
    if (canonicalDeletable) {
      await unlinkWithRetry(canonicalPath);
      removed = true;
    }
    return removed;
  }

  /** 从磁盘分片重建索引：按内容 id 归组（规范文件名优先于旧规则文件名），坏文件跳过；规范文件名在目录中存在时跳过同 id 旧规则记录；legacy 仅补充分片中不存在的 id。 */
  async function rebuildProjectIndexFromShards(legacyList) {
    const names = await readDirNames(projectsDir);
    const nameSet = new Set(names);
    const byId = new Map();
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const { value } = await readJsonFile(join(projectsDir, name));
      if (!isProjectRecord(value)) continue;
      const id = value.id;
      // 规范分片文件名在目录中存在时（无论内容是否损坏），旧规则分片里的该 id 记录不再参与重建，与 readProjectShard 保持一致
      if (name !== safeProjectFilename(id) && name === safeLegacyProjectFilename(id) && nameSet.has(safeProjectFilename(id))) continue;
      const priority = name === safeProjectFilename(id) ? 3 : name === safeLegacyProjectFilename(id) ? 2 : 1;
      const prev = byId.get(id);
      if (!prev || priority > prev.priority) {
        byId.set(id, { data: value, priority });
      }
    }
    if (Array.isArray(legacyList)) {
      for (const proj of legacyList) {
        if (!isProjectRecord(proj) || byId.has(proj.id)) continue;
        await writeProjectShard(proj.id, proj);
        byId.set(proj.id, { data: proj, priority: 3 });
      }
    }
    const index = [...byId.values()].map((item) => toIndexEntry(item.data));
    index.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || String(a.id).localeCompare(String(b.id)));
    await atomicWriteJson(projectsIndexPath, index);
    return index;
  }

  async function ensureShardedProjectsMigrated() {
    if (migrated) return;
    if (!migrationPromise) {
      migrationPromise = (async () => {
        const existingIndex = await safeReadJson(projectsIndexPath, null);
        if (Array.isArray(existingIndex)) {
          await archiveLegacyProjects();
          migrated = true;
          return;
        }
        const legacyList = await safeReadJson(legacyProjectsPath, null);
        const shardNames = (await readDirNames(projectsDir)).filter((name) => name.endsWith('.json'));
        if (shardNames.length > 0) {
          // 分片优先：索引缺失/损坏时从分片重建，绝不用 legacy 覆盖已有分片
          await ensureDir();
          await rebuildProjectIndexFromShards(legacyList);
          await archiveLegacyProjects();
        } else if (Array.isArray(legacyList) && legacyList.length) {
          await ensureDir();
          const index = [];
          const seen = new Set();
          for (const proj of legacyList) {
            if (!isProjectRecord(proj) || seen.has(proj.id)) continue;
            seen.add(proj.id);
            await writeProjectShard(proj.id, proj);
            index.push(toIndexEntry(proj));
          }
          await atomicWriteJson(projectsIndexPath, index);
          await archiveLegacyProjects();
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
    const loaded = await Promise.all(index.map((entry) => readProjectShard(entry.id)));
    return loaded.filter(Boolean);
  }

  async function getProject(id) {
    await ensureShardedProjectsMigrated();
    if (!id) return null;
    return readProjectShard(id);
  }

  async function saveProject(project) {
    return serialized(async () => {
      await ensureDir();
      await ensureShardedProjectsMigrated();
      const now = new Date().toISOString();
      const next = { ...project, updatedAt: now };
      if (!next.createdAt) next.createdAt = now;
      await writeProjectShard(next.id, next);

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
      const cur = await readProjectShard(id);
      if (!cur) return null;
      const updated = {
        ...updater(cur),
        id,
        updatedAt: new Date().toISOString(),
      };
      await writeProjectShard(id, updated);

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
      const existedInIndex = next.length !== index.length;
      // 无论索引里有没有该 id 都清理其分片；先删分片再写索引，删除失败时索引保持原样
      const removedShard = await removeProjectShardFiles(id);
      if (existedInIndex) {
        await atomicWriteJson(projectsIndexPath, next);
      }
      return existedInIndex || removedShard;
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
