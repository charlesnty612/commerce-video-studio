import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createStore } from '../miniapp/node/store.mjs';

function hash10(id) {
  return createHash('sha256').update(String(id)).digest('hex').slice(0, 10);
}

function canonicalName(id) {
  return `${String(id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}-${hash10(id)}.json`;
}

function legacyName(id) {
  return `${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}.json`;
}

function sanitize(id) {
  return String(id).replace(/[^A-Za-z0-9_-]/g, '_');
}

async function listProjectFiles(dir) {
  const names = await readdir(join(dir, 'projects')).catch(() => []);
  return names.filter((name) => name.endsWith('.json')).sort();
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function readProjectRecords(dir) {
  const records = [];
  for (const name of await listProjectFiles(dir)) {
    try {
      const value = JSON.parse(await readFile(join(dir, 'projects', name), 'utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.id === 'string') {
        records.push(value);
      }
    } catch {
      // 忽略损坏文件
    }
  }
  return records;
}

/** 按文件内容查找属于指定 id 的分片文件名，避免在断言里写死具体文件名。 */
async function findProjectFilesById(dir, id) {
  const found = [];
  for (const name of await listProjectFiles(dir)) {
    try {
      const value = JSON.parse(await readFile(join(dir, 'projects', name), 'utf8'));
      if (value && value.id === id) found.push(name);
    } catch {
      // 忽略损坏文件
    }
  }
  return found;
}

/** 在 Windows 上用 PowerShell 以指定共享模式打开文件并短暂持锁，ready 标记确保锁已生效。 */
async function withWindowsLock(filePath, { ms, share = 'none' }, fn) {
  const readyPath = `${filePath}.lock-ready-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const psQuote = (value) => value.replace(/'/g, "''");
  const accessMode = share === 'none' ? 'ReadWrite' : 'Read';
  const shareMode = share === 'none' ? 'None' : 'Read';
  const script = [
    "$ProgressPreference = 'SilentlyContinue'",
    `$fs = [System.IO.File]::Open('${psQuote(filePath)}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::${accessMode}, [System.IO.FileShare]::${shareMode})`,
    `Set-Content -LiteralPath '${psQuote(readyPath)}' -Value 'ready'`,
    `Start-Sleep -Milliseconds ${ms}`,
    '$fs.Close()',
  ].join('; ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { stdio: 'ignore' });
  const closed = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  try {
    const deadline = Date.now() + 10000;
    for (;;) {
      try {
        await access(readyPath);
        break;
      } catch {
        // 锁进程尚未就绪
      }
      if (Date.now() > deadline) throw new Error('等待 Windows 文件锁就绪超时');
      if (child.exitCode !== null) throw new Error(`Windows 文件锁进程提前退出（${child.exitCode}）`);
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }
    return await fn();
  } finally {
    await closed.catch(() => {});
    await rm(readyPath, { force: true }).catch(() => {});
  }
}

test('pr16 store: 特殊字符 ID（A/B 与 A_B）规范分片带哈希不碰撞且删除互不影响', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    const store = createStore(dir);
    await store.saveProject({ id: 'A/B', title: '斜杠项目', sceneId: 'ugc' });
    await store.saveProject({ id: 'A_B', title: '下划线项目', sceneId: 'talking_head' });
    await store.saveProject({ id: 'plain-id_1', title: '普通 ID' });

    const names = ['A/B', 'A_B', 'plain-id_1'].map(canonicalName);
    assert.equal(new Set(names).size, 3);
    for (const [id, name] of [['A/B', names[0]], ['A_B', names[1]], ['plain-id_1', names[2]]]) {
      assert.equal(existsSync(join(dir, 'projects', name)), true);
      assert.equal((await readJson(join(dir, 'projects', name))).id, id);
      assert.deepEqual(await findProjectFilesById(dir, id), [name]);
    }

    const all = await store.listProjects();
    assert.equal(all.length, 3);
    assert.equal((await store.getProject('A/B')).title, '斜杠项目');
    assert.equal((await store.getProject('A_B')).title, '下划线项目');
    assert.equal((await store.getProject('plain-id_1')).title, '普通 ID');

    // 更新 A/B 不覆盖 A_B
    await store.updateProject('A/B', (cur) => ({ ...cur, title: '斜杠项目-更新' }));
    assert.equal((await store.getProject('A/B')).title, '斜杠项目-更新');
    assert.equal((await store.getProject('A_B')).title, '下划线项目');

    // 删除 A/B 后 A_B 仍完好
    assert.equal(await store.deleteProject('A/B'), true);
    assert.equal(existsSync(join(dir, 'projects', canonicalName('A/B'))), false);
    assert.equal(existsSync(join(dir, 'projects', canonicalName('A_B'))), true);
    assert.deepEqual(await findProjectFilesById(dir, 'A/B'), []);
    assert.equal((await store.getProject('A_B')).title, '下划线项目');

    // 放入旧规则文件名分片 A_B.json（id 属于 A_B，而非 A:B），删除不存在的 A:B 不得动任何文件
    await writeFile(
      join(dir, 'projects', legacyName('A_B')),
      JSON.stringify({ id: 'A_B', title: '旧规则文件' }, null, 2),
      'utf8',
    );
    const before = await listProjectFiles(dir);
    assert.equal(await store.deleteProject('A:B'), false);
    assert.deepEqual(await listProjectFiles(dir), before);
    assert.equal(await store.deleteProject('A/B'), false);
    assert.deepEqual(await listProjectFiles(dir), before);
    // 规范分片优先于旧规则文件
    assert.equal((await store.getProject('A_B')).title, '下划线项目');
    // id 不匹配的旧文件不得被读取当成分片
    assert.equal(await store.getProject('A:B'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 大小写不同的 ID（Ab 与 aB）可在同一目录共存', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    const store = createStore(dir);
    await store.saveProject({ id: 'Ab', title: '大写A-小写b' });
    await store.saveProject({ id: 'aB', title: '小写a-大写B' });

    assert.notEqual(canonicalName('Ab').toLowerCase(), canonicalName('aB').toLowerCase());
    const files = await listProjectFiles(dir);
    assert.equal(files.includes(canonicalName('Ab')), true);
    assert.equal(files.includes(canonicalName('aB')), true);

    const all = await store.listProjects();
    assert.equal(all.length, 2);
    assert.equal((await store.getProject('Ab')).title, '大写A-小写b');
    assert.equal((await store.getProject('aB')).title, '小写a-大写B');

    await store.updateProject('Ab', (cur) => ({ ...cur, title: 'Ab-更新' }));
    assert.equal((await store.getProject('Ab')).title, 'Ab-更新');
    assert.equal((await store.getProject('aB')).title, '小写a-大写B');

    assert.equal(await store.deleteProject('Ab'), true);
    assert.equal(await store.getProject('Ab'), null);
    assert.equal((await store.getProject('aB')).title, '小写a-大写B');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 旧规则分片兼容（读取、写入规范名并清理旧文件、删除）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    // 旧规则：A/B -> A_B.json；纯小写 ID 旧规则也是直接 <id>.json，现在全部迁到带哈希规范名
    const slashLegacyPath = join(dir, 'projects', legacyName('A/B'));
    const plainLegacyPath = join(dir, 'projects', legacyName('plain-old'));
    await writeFile(
      slashLegacyPath,
      JSON.stringify({ id: 'A/B', title: '旧分片标题', sceneId: 'ugc', createdAt: '2025-01-01T00:00:00.000Z' }, null, 2),
      'utf8',
    );
    await writeFile(
      plainLegacyPath,
      JSON.stringify({ id: 'plain-old', title: '旧普通分片', sceneId: 'ugc', createdAt: '2025-01-01T00:00:00.000Z' }, null, 2),
      'utf8',
    );
    await writeFile(
      join(dir, 'projects-index.json'),
      JSON.stringify(
        [
          { id: 'A/B', title: '旧分片标题', sceneId: 'ugc' },
          { id: 'plain-old', title: '旧普通分片', sceneId: 'ugc' },
        ],
        null,
        2,
      ),
      'utf8',
    );

    const store = createStore(dir);
    assert.equal((await store.getProject('A/B')).title, '旧分片标题');
    assert.equal((await store.getProject('plain-old')).title, '旧普通分片');
    const listed = await store.listProjects();
    assert.equal(listed.length, 2);

    const updated = await store.updateProject('A/B', (cur) => ({ ...cur, title: '更新后的标题' }));
    assert.equal(updated.title, '更新后的标题');
    assert.equal(existsSync(join(dir, 'projects', canonicalName('A/B'))), true);
    assert.equal(existsSync(slashLegacyPath), false);

    await store.updateProject('plain-old', (cur) => ({ ...cur, title: '更新后的普通标题' }));
    assert.equal(existsSync(join(dir, 'projects', canonicalName('plain-old'))), true);
    assert.equal(existsSync(plainLegacyPath), false);
    assert.equal((await store.getProject('plain-old')).title, '更新后的普通标题');

    assert.equal(await store.deleteProject('A/B'), true);
    assert.equal(existsSync(join(dir, 'projects', canonicalName('A/B'))), false);
    assert.equal(await store.deleteProject('plain-old'), true);
    assert.equal(existsSync(join(dir, 'projects', canonicalName('plain-old'))), false);
    assert.deepEqual(await store.listProjects(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 索引丢失时从分片重建，更新标题不回退、迁移后新项目仍在索引、legacy 归档', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    const legacyProjects = [
      { id: 'legacy_p1', title: '旧标题', sceneId: 'ugc', createdAt: '2025-01-01T00:00:00.000Z' },
      { id: 'legacy_p2', title: '旧项目二', sceneId: 'ugc', createdAt: '2025-01-02T00:00:00.000Z' },
    ];
    await writeFile(join(dir, 'projects.json'), JSON.stringify(legacyProjects, null, 2), 'utf8');

    const store1 = createStore(dir);
    assert.equal((await store1.listProjects()).length, 2);
    assert.equal(existsSync(join(dir, 'projects.json')), false);
    assert.equal(existsSync(join(dir, 'projects.json.migrated')), true);

    await store1.updateProject('legacy_p1', (cur) => ({ ...cur, title: '分片里的新标题' }));
    await store1.saveProject({ id: 'new_p2', title: '迁移后新建项目', sceneId: 'talking_head' });

    // 模拟索引丢失（文件被删除）+ 陈旧 legacy 再次出现
    await rm(join(dir, 'projects-index.json'));
    await writeFile(
      join(dir, 'projects.json'),
      JSON.stringify(
        [
          { id: 'legacy_p1', title: '陈旧旧标题', sceneId: 'ugc' },
          { id: 'legacy_p3', title: '仅存在于 legacy 的项目', sceneId: 'ugc' },
        ],
        null,
        2,
      ),
      'utf8',
    );

    const store2 = createStore(dir);
    const rebuilt = await store2.listProjects();
    const byId = new Map(rebuilt.map((p) => [p.id, p]));
    assert.equal(byId.size, 4);
    // 分片优先：已更新的标题不得被 legacy 覆盖
    assert.equal(byId.get('legacy_p1').title, '分片里的新标题');
    assert.equal(byId.get('legacy_p2').title, '旧项目二');
    // 迁移后新建的项目从分片恢复
    assert.equal(byId.get('new_p2').title, '迁移后新建项目');
    // legacy 中分片不存在的 id 被合并并写成带哈希的规范分片
    assert.equal(byId.get('legacy_p3').title, '仅存在于 legacy 的项目');
    assert.equal(existsSync(join(dir, 'projects', canonicalName('legacy_p3'))), true);
    assert.equal((await readJson(join(dir, 'projects', canonicalName('legacy_p3')))).id, 'legacy_p3');
    // legacy 被归档，不再作为数据源
    assert.equal(existsSync(join(dir, 'projects.json')), false);
    assert.equal(existsSync(join(dir, 'projects.json.migrated')), true);

    // 损坏的索引（非数组）同样触发重建
    await writeFile(join(dir, 'projects-index.json'), JSON.stringify({ broken: true }), 'utf8');
    const store3 = createStore(dir);
    const rebuilt2 = await store3.listProjects();
    assert.equal(rebuilt2.length, 4);
    assert.equal((await store3.getProject('legacy_p1')).title, '分片里的新标题');
    assert.equal((await store3.getProject('new_p2')).title, '迁移后新建项目');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 无索引时旧规则分片可重建索引并正常读取/更新/删除', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    // 旧规则：Old#1 -> Old_1.json
    const legacyPath = join(dir, 'projects', legacyName('Old#1'));
    await writeFile(legacyPath, JSON.stringify({ id: 'Old#1', title: '无索引旧分片' }, null, 2), 'utf8');

    const store = createStore(dir);
    const listed = await store.listProjects();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'Old#1');
    assert.equal((await store.getProject('Old#1')).title, '无索引旧分片');

    await store.updateProject('Old#1', (cur) => ({ ...cur, title: '已更新旧分片' }));
    assert.equal((await store.getProject('Old#1')).title, '已更新旧分片');
    assert.equal(existsSync(join(dir, 'projects', canonicalName('Old#1'))), true);
    assert.equal(existsSync(legacyPath), false);

    assert.equal(await store.deleteProject('Old#1'), true);
    assert.equal(existsSync(join(dir, 'projects', canonicalName('Old#1'))), false);
    assert.deepEqual(await store.listProjects(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 并发迁移只执行一次且 legacy 归档', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await writeFile(
      join(dir, 'projects.json'),
      JSON.stringify([{ id: 'p_concurrent', title: '并发迁移项目' }], null, 2),
      'utf8',
    );
    const store = createStore(dir);
    const [got, listed, listedAgain, saved] = await Promise.all([
      store.getProject('p_concurrent'),
      store.listProjects(),
      store.listProjects(),
      store.saveProject({ id: 'p_saved', title: '并发期间新建' }),
    ]);
    assert.equal(got.title, '并发迁移项目');
    assert.equal(listed.length, 1);
    assert.equal(listedAgain.length, 1);
    assert.equal(saved.id, 'p_saved');

    const index = await readJson(join(dir, 'projects-index.json'));
    assert.equal(index.length, 2);
    assert.deepEqual(new Set(index.map((e) => e.id)), new Set(['p_concurrent', 'p_saved']));
    assert.equal(existsSync(join(dir, 'projects', canonicalName('p_concurrent'))), true);
    assert.equal(existsSync(join(dir, 'projects.json')), false);
    assert.equal(existsSync(join(dir, 'projects.json.migrated')), true);

    // 同一 store 实例在已迁移后不会再次从 legacy 读取
    await writeFile(
      join(dir, 'projects.json'),
      JSON.stringify([{ id: 'stale_only', title: '不应再迁移' }], null, 2),
      'utf8',
    );
    const after = await store.listProjects();
    assert.deepEqual(new Set(after.map((p) => p.id)), new Set(['p_concurrent', 'p_saved']));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 旧规则分片 a_b.json(id a/b) 与新项目 a_b 共存且读/写/删互不影响', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const legacyPath = join(dir, 'projects', 'a_b.json');
    const legacyProject = { id: 'a/b', title: '旧斜杠项目', sceneId: 'ugc', createdAt: '2025-01-01T00:00:00.000Z' };
    await writeFile(legacyPath, JSON.stringify(legacyProject, null, 2), 'utf8');
    await writeFile(
      join(dir, 'projects-index.json'),
      JSON.stringify([{ id: 'a/b', title: '旧斜杠项目', sceneId: 'ugc' }], null, 2),
      'utf8',
    );

    const store = createStore(dir);
    assert.equal((await store.getProject('a/b')).title, '旧斜杠项目');

    await store.saveProject({ id: 'a_b', title: '新下划线项目', sceneId: 'talking_head' });

    assert.equal((await store.getProject('a_b')).title, '新下划线项目');
    assert.equal((await store.getProject('a/b')).title, '旧斜杠项目');
    // 新项目写入带哈希的规范分片；旧规则 a_b.json 内容属于 a/b，不得被覆盖或删除
    assert.equal((await readJson(join(dir, 'projects', canonicalName('a_b')))).id, 'a_b');
    assert.equal((await readJson(legacyPath)).id, 'a/b');
    assert.equal((await readJson(legacyPath)).title, '旧斜杠项目');
    const listed = await store.listProjects();
    assert.equal(listed.length, 2);
    assert.deepEqual(new Set(listed.map((p) => p.id)), new Set(['a/b', 'a_b']));
    const index = await readJson(join(dir, 'projects-index.json'));
    assert.deepEqual(new Set(index.map((e) => e.id)), new Set(['a/b', 'a_b']));

    // 更新新项目同样不影响旧项目
    await store.updateProject('a_b', (cur) => ({ ...cur, title: '新下划线项目-更新' }));
    assert.equal((await store.getProject('a_b')).title, '新下划线项目-更新');
    assert.equal((await store.getProject('a/b')).title, '旧斜杠项目');
    assert.equal((await readJson(legacyPath)).id, 'a/b');

    // 删除新项目只删带哈希的规范分片，旧规则 a_b.json 仍属于 a/b
    assert.equal(await store.deleteProject('a_b'), true);
    assert.equal(existsSync(join(dir, 'projects', canonicalName('a_b'))), false);
    assert.equal(existsSync(legacyPath), true);
    assert.equal((await store.getProject('a_b')), null);
    assert.equal((await store.getProject('a/b')).title, '旧斜杠项目');
    assert.deepEqual((await store.listProjects()).map((p) => p.id), ['a/b']);

    // 更新 a/b 后写入自己的规范分片并清理旧规则文件
    await store.updateProject('a/b', (cur) => ({ ...cur, title: '旧斜杠项目-更新' }));
    assert.equal((await store.getProject('a/b')).title, '旧斜杠项目-更新');
    assert.equal(existsSync(join(dir, 'projects', canonicalName('a/b'))), true);
    assert.equal(existsSync(legacyPath), false);

    assert.equal(await store.deleteProject('a/b'), true);
    assert.equal(existsSync(join(dir, 'projects', canonicalName('a/b'))), false);
    assert.deepEqual(await store.listProjects(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 预置 A_B.json(id A_B) 后保存 a_b 两者都在且后续更新/删除互不影响', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const legacyPath = join(dir, 'projects', 'A_B.json');
    await writeFile(
      legacyPath,
      JSON.stringify({ id: 'A_B', title: '旧大写下划线', sceneId: 'ugc' }, null, 2),
      'utf8',
    );
    await writeFile(
      join(dir, 'projects-index.json'),
      JSON.stringify([{ id: 'A_B', title: '旧大写下划线', sceneId: 'ugc' }], null, 2),
      'utf8',
    );

    const store = createStore(dir);
    await store.saveProject({ id: 'a_b', title: '新小写下划线', sceneId: 'talking_head' });

    assert.equal((await store.getProject('a_b')).title, '新小写下划线');
    assert.equal((await store.getProject('A_B')).title, '旧大写下划线');
    assert.equal(existsSync(legacyPath), true);
    assert.equal((await readJson(legacyPath)).id, 'A_B');
    assert.equal((await readJson(join(dir, 'projects', canonicalName('a_b')))).id, 'a_b');
    const listed = await store.listProjects();
    assert.equal(listed.length, 2);
    assert.deepEqual(new Set(listed.map((p) => p.id)), new Set(['A_B', 'a_b']));
    const records = await readProjectRecords(dir);
    const byId = new Map(records.map((r) => [r.id, r]));
    assert.equal(byId.get('A_B').title, '旧大写下划线');
    assert.equal(byId.get('a_b').title, '新小写下划线');

    // 更新 A_B 写入自己的规范分片并清理旧规则 A_B.json，不得覆盖 a_b
    await store.updateProject('A_B', (cur) => ({ ...cur, title: 'A_B 更新后' }));
    assert.equal((await store.getProject('A_B')).title, 'A_B 更新后');
    assert.equal((await store.getProject('a_b')).title, '新小写下划线');
    assert.equal(existsSync(join(dir, 'projects', canonicalName('A_B'))), true);
    assert.equal(existsSync(legacyPath), false);

    // 删除 A_B 后 a_b 仍在
    assert.equal(await store.deleteProject('A_B'), true);
    assert.equal(await store.getProject('A_B'), null);
    assert.equal((await store.getProject('a_b')).title, '新小写下划线');
    const remaining = await readProjectRecords(dir);
    assert.deepEqual(remaining.map((r) => r.id), ['a_b']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 目标规范分片损坏或非记录时改名为 .orphan 保留原内容后再写入', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const corruptRaw = '{ broken json';
    const nonRecordRaw = JSON.stringify(['not', 'a', 'record'], null, 2);
    const b1Path = join(dir, 'projects', canonicalName('b1'));
    const b2Path = join(dir, 'projects', canonicalName('b2'));
    const legacyCorruptPath = join(dir, 'projects', legacyName('c1'));
    await writeFile(b1Path, corruptRaw, 'utf8');
    await writeFile(`${b1Path}.orphan`, 'older-orphan', 'utf8');
    await writeFile(b2Path, nonRecordRaw, 'utf8');
    // 旧规则文件损坏时保持原样，不覆盖也不删除
    await writeFile(legacyCorruptPath, corruptRaw, 'utf8');

    const store = createStore(dir);
    await store.saveProject({ id: 'b1', title: '新项目一' });
    await store.saveProject({ id: 'b2', title: '新项目二' });
    await store.saveProject({ id: 'c1', title: '新项目三' });

    assert.equal((await store.getProject('b1')).title, '新项目一');
    assert.equal((await store.getProject('b2')).title, '新项目二');
    assert.equal((await readFile(`${b1Path}.orphan`, 'utf8')), corruptRaw);
    assert.equal((await readFile(`${b2Path}.orphan`, 'utf8')), nonRecordRaw);
    assert.equal((await readJson(b1Path)).id, 'b1');
    assert.equal((await readJson(b2Path)).id, 'b2');
    assert.equal((await readFile(legacyCorruptPath, 'utf8')), corruptRaw);
    assert.equal((await store.getProject('c1')).title, '新项目三');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 删除只删 id 严格相符的文件，不误删损坏/其他 id 分片', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const corruptLegacyRaw = '{ still broken';
    const corruptLegacyPath = join(dir, 'projects', legacyName('x'));
    const corruptCanonicalPath = join(dir, 'projects', canonicalName('y'));
    const foreignCanonicalPath = join(dir, 'projects', canonicalName('z'));
    const legacyA_BPath = join(dir, 'projects', 'A_B.json');
    await writeFile(corruptLegacyPath, corruptLegacyRaw, 'utf8');
    await writeFile(corruptCanonicalPath, corruptLegacyRaw, 'utf8');
    await writeFile(
      foreignCanonicalPath,
      JSON.stringify({ id: 'other', title: '别人的记录' }, null, 2),
      'utf8',
    );
    await writeFile(
      legacyA_BPath,
      JSON.stringify({ id: 'A_B', title: '旧大写下划线' }, null, 2),
      'utf8',
    );
    await writeFile(
      join(dir, 'projects-index.json'),
      JSON.stringify([{ id: 'x' }, { id: 'y' }, { id: 'z' }], null, 2),
      'utf8',
    );

    const store = createStore(dir);
    // 旧规则损坏文件不删除
    assert.equal(await store.deleteProject('x'), true);
    assert.equal(existsSync(corruptLegacyPath), true);
    assert.equal(await readFile(corruptLegacyPath, 'utf8'), corruptLegacyRaw);

    // 规范路径上的损坏文件属于该 id，删除
    assert.equal(await store.deleteProject('y'), true);
    assert.equal(existsSync(corruptCanonicalPath), false);

    // 规范路径上是其他 id 的合法记录（哈希碰撞场景），保留
    assert.equal(await store.deleteProject('z'), true);
    assert.equal(existsSync(foreignCanonicalPath), true);
    assert.equal((await readJson(foreignCanonicalPath)).id, 'other');

    // 旧规则文件名与别的 id 记录重名时，id 不严格相等不得删除
    assert.equal(await store.deleteProject('a_b'), false);
    assert.equal(await store.deleteProject('A:B'), false);
    assert.equal(existsSync(legacyA_BPath), true);
    assert.equal((await readJson(legacyA_BPath)).id, 'A_B');
    assert.equal((await store.getProject('A_B')).title, '旧大写下划线');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 旧规则残留分片不会把较新的规范记录覆盖回旧数据（保存与重建）', async () => {
  // 1) 索引正常、同时存在旧规则与规范分片时保存同名清洗 id
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const stale = { id: 'a/b', title: 'STALE-legacy', updatedAt: '2025-01-01T00:00:00.000Z' };
    const fresh = { id: 'a/b', title: 'NEW-canonical', updatedAt: '2026-01-01T00:00:00.000Z' };
    const legacyPath = join(dir, 'projects', 'a_b.json');
    const canonicalPath = join(dir, 'projects', canonicalName('a/b'));
    await writeFile(legacyPath, JSON.stringify(stale, null, 2), 'utf8');
    await writeFile(canonicalPath, JSON.stringify(fresh, null, 2), 'utf8');
    await writeFile(
      join(dir, 'projects-index.json'),
      JSON.stringify([{ id: 'a/b', title: 'NEW-canonical' }], null, 2),
      'utf8',
    );

    const store = createStore(dir);
    assert.equal((await store.getProject('a/b')).title, 'NEW-canonical');
    assert.equal((await store.listProjects())[0].title, 'NEW-canonical');

    await store.saveProject({ id: 'a_b', title: '下划线新项目' });
    assert.equal((await store.getProject('a/b')).title, 'NEW-canonical');
    assert.equal((await readJson(canonicalPath)).title, 'NEW-canonical');
    assert.equal((await readJson(legacyPath)).title, 'STALE-legacy');
    assert.equal((await store.getProject('a_b')).title, '下划线新项目');

    await store.updateProject('a/b', (cur) => ({ ...cur, title: 'NEW-2' }));
    assert.equal((await store.getProject('a/b')).title, 'NEW-2');

    // 删除 a/b 清理规范分片与同 id 旧规则残留
    assert.equal(await store.deleteProject('a/b'), true);
    assert.equal(existsSync(canonicalPath), false);
    assert.equal(existsSync(legacyPath), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 2) 索引缺失 + legacy projects.json 含 a_b 时的重建路径
  const dir2 = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir2, 'projects'), { recursive: true });
    const stale = { id: 'a/b', title: 'STALE-legacy', updatedAt: '2025-01-01T00:00:00.000Z' };
    const fresh = { id: 'a/b', title: 'NEW-canonical', updatedAt: '2026-01-01T00:00:00.000Z' };
    const legacyPath = join(dir2, 'projects', 'a_b.json');
    const canonicalPath = join(dir2, 'projects', canonicalName('a/b'));
    await writeFile(legacyPath, JSON.stringify(stale, null, 2), 'utf8');
    await writeFile(canonicalPath, JSON.stringify(fresh, null, 2), 'utf8');
    await writeFile(
      join(dir2, 'projects.json'),
      JSON.stringify([{ id: 'a_b', title: 'legacy 下划线', sceneId: 'talking_head' }], null, 2),
      'utf8',
    );

    const store2 = createStore(dir2);
    const rebuilt = await store2.listProjects();
    const byId = new Map(rebuilt.map((p) => [p.id, p]));
    assert.equal(byId.get('a/b').title, 'NEW-canonical');
    assert.equal(byId.get('a_b').title, 'legacy 下划线');
    assert.equal((await store2.getProject('a/b')).title, 'NEW-canonical');
    assert.equal((await readJson(canonicalPath)).title, 'NEW-canonical');
    assert.equal((await readJson(legacyPath)).title, 'STALE-legacy');
    assert.equal(existsSync(join(dir2, 'projects', canonicalName('a_b'))), true);
    assert.equal(existsSync(join(dir2, 'projects.json.migrated')), true);

    await store2.saveProject({ id: 'a_b', title: '更新下划线' });
    assert.equal((await store2.getProject('a/b')).title, 'NEW-canonical');
    assert.equal((await store2.getProject('a_b')).title, '更新下划线');
    assert.equal((await readJson(canonicalPath)).title, 'NEW-canonical');
  } finally {
    await rm(dir2, { recursive: true, force: true });
  }
});

test('pr16 store: 迁移与索引重建路径不覆盖旧记录，legacy 补写走 writeProjectShard', async () => {
  // 1) legacy projects.json 迁移：A_B 与 a_b 大写/小写 ID 写入各自带哈希规范分片
  const migrateDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await writeFile(
      join(migrateDir, 'projects.json'),
      JSON.stringify(
        [
          { id: 'A_B', title: '迁移大写', sceneId: 'ugc', createdAt: '2025-01-01T00:00:00.000Z' },
          { id: 'a_b', title: '迁移小写', sceneId: 'ugc', createdAt: '2025-01-02T00:00:00.000Z' },
        ],
        null,
        2,
      ),
      'utf8',
    );
    const store = createStore(migrateDir);
    const listed = await store.listProjects();
    assert.equal(listed.length, 2);
    assert.deepEqual(new Set(listed.map((p) => p.id)), new Set(['A_B', 'a_b']));
    assert.equal((await store.getProject('A_B')).title, '迁移大写');
    assert.equal((await store.getProject('a_b')).title, '迁移小写');
    assert.equal(existsSync(join(migrateDir, 'projects', canonicalName('A_B'))), true);
    assert.equal(existsSync(join(migrateDir, 'projects', canonicalName('a_b'))), true);
    const migratedRecords = await readProjectRecords(migrateDir);
    assert.deepEqual(new Set(migratedRecords.map((r) => r.id)), new Set(['A_B', 'a_b']));
    assert.equal(existsSync(join(migrateDir, 'projects.json.migrated')), true);
  } finally {
    await rm(migrateDir, { recursive: true, force: true });
  }

  // 2) 索引缺失重建：旧规则分片 a_b.json(id a/b) 与 legacy 中新增的 a_b 共存
  const rebuildDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(rebuildDir, 'projects'), { recursive: true });
    await writeFile(
      join(rebuildDir, 'projects', 'a_b.json'),
      JSON.stringify({ id: 'a/b', title: '分片斜杠', sceneId: 'ugc' }, null, 2),
      'utf8',
    );
    await writeFile(
      join(rebuildDir, 'projects.json'),
      JSON.stringify(
        [
          { id: 'a/b', title: 'legacy 陈旧斜杠', sceneId: 'ugc' },
          { id: 'a_b', title: 'legacy 下划线', sceneId: 'talking_head' },
        ],
        null,
        2,
      ),
      'utf8',
    );
    const store = createStore(rebuildDir);
    const rebuilt = await store.listProjects();
    assert.equal(rebuilt.length, 2);
    assert.deepEqual(new Set(rebuilt.map((p) => p.id)), new Set(['a/b', 'a_b']));
    // 分片优先，不被 legacy 陈旧数据覆盖
    assert.equal((await store.getProject('a/b')).title, '分片斜杠');
    assert.equal((await store.getProject('a_b')).title, 'legacy 下划线');
    assert.equal((await readJson(join(rebuildDir, 'projects', 'a_b.json'))).id, 'a/b');
    assert.equal(existsSync(join(rebuildDir, 'projects', canonicalName('a_b'))), true);
    assert.equal(existsSync(join(rebuildDir, 'projects.json.migrated')), true);
  } finally {
    await rm(rebuildDir, { recursive: true, force: true });
  }

  // 3) 重建时 legacy 补写遇到损坏的规范分片：先改 .orphan 再写，不裸写覆盖
  const orphanDir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(orphanDir, 'projects'), { recursive: true });
    const corruptRaw = '{ broken legacy target';
    const targetPath = join(orphanDir, 'projects', canonicalName('p_new'));
    await writeFile(targetPath, corruptRaw, 'utf8');
    await writeFile(
      join(orphanDir, 'projects.json'),
      JSON.stringify([{ id: 'p_new', title: '从 legacy 补写' }], null, 2),
      'utf8',
    );
    const store = createStore(orphanDir);
    const list = await store.listProjects();
    assert.equal(list.length, 1);
    assert.equal(list[0].title, '从 legacy 补写');
    assert.equal((await readJson(targetPath)).id, 'p_new');
    assert.equal((await readFile(`${targetPath}.orphan`, 'utf8')), corruptRaw);
  } finally {
    await rm(orphanDir, { recursive: true, force: true });
  }
});

test('pr16 store: 规范文件名哈希碰撞（目标属于别的 id）时拒绝写入并保留原记录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const targetPath = join(dir, 'projects', canonicalName('x'));
    await writeFile(
      targetPath,
      JSON.stringify({ id: 'other', title: '别人的项目' }, null, 2),
      'utf8',
    );
    await writeFile(
      join(dir, 'projects-index.json'),
      JSON.stringify([{ id: 'x', title: 'x' }, { id: 'other', title: '别人的项目' }], null, 2),
      'utf8',
    );

    const store = createStore(dir);
    await assert.rejects(
      store.saveProject({ id: 'x', title: '覆盖尝试' }),
      /项目分片文件名冲突/,
    );
    assert.equal((await readJson(targetPath)).id, 'other');
    assert.equal((await readJson(targetPath)).title, '别人的项目');
    const index = await readJson(join(dir, 'projects-index.json'));
    assert.deepEqual(new Set(index.map((e) => e.id)), new Set(['x', 'other']));

    assert.equal(await store.getProject('x'), null);
    assert.equal(await store.updateProject('x', () => ({ title: '不应写入' })), null);
    assert.equal((await readJson(targetPath)).id, 'other');
    assert.equal((await readJson(targetPath)).title, '别人的项目');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 索引缺少条目但分片存在时仍可删除，索引重建后不会复活', async () => {
  // 1) 索引缺少 id，但规范分片存在
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const shardPath = join(dir, 'projects', canonicalName('p1'));
    await writeFile(shardPath, JSON.stringify({ id: 'p1', title: '索引缺失分片' }, null, 2), 'utf8');
    await writeFile(
      join(dir, 'projects-index.json'),
      JSON.stringify([{ id: 'other', title: '其他项目' }], null, 2),
      'utf8',
    );

    const store = createStore(dir);
    assert.equal((await store.getProject('p1')).title, '索引缺失分片');
    assert.equal(await store.deleteProject('p1'), true);
    assert.equal(existsSync(shardPath), false);
    assert.equal(await store.getProject('p1'), null);
    assert.equal(await store.deleteProject('p1'), false);
    assert.deepEqual((await readJson(join(dir, 'projects-index.json'))).map((e) => e.id), ['other']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 2) 完全没有索引文件时，删除规范分片与旧规则分片同样生效
  const dir2 = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir2, 'projects'), { recursive: true });
    const canonicalPath = join(dir2, 'projects', canonicalName('p2'));
    const legacyPath = join(dir2, 'projects', legacyName('p3'));
    await writeFile(canonicalPath, JSON.stringify({ id: 'p2', title: '规范分片' }, null, 2), 'utf8');
    await writeFile(legacyPath, JSON.stringify({ id: 'p3', title: '旧规则分片' }, null, 2), 'utf8');

    const store = createStore(dir2);
    assert.equal(await store.deleteProject('p2'), true);
    assert.equal(existsSync(canonicalPath), false);
    assert.equal(await store.deleteProject('p3'), true);
    assert.equal(existsSync(legacyPath), false);
    assert.deepEqual(await store.listProjects(), []);
  } finally {
    await rm(dir2, { recursive: true, force: true });
  }
});

test('pr16 store: 非 ENOENT 读取错误（EISDIR）不会被当成文件不存在', async () => {
  // 1) 规范分片路径是目录：读取、列表、删除都必须抛 EISDIR，且索引保持原样
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    const blockedPath = join(dir, 'projects', canonicalName('locked'));
    await mkdir(blockedPath, { recursive: true });
    await writeFile(
      join(dir, 'projects-index.json'),
      JSON.stringify([{ id: 'locked', title: '被占用' }], null, 2),
      'utf8',
    );

    const store = createStore(dir);
    await assert.rejects(store.getProject('locked'), (err) => err?.code === 'EISDIR');
    await assert.rejects(store.listProjects(), (err) => err?.code === 'EISDIR');
    await assert.rejects(store.deleteProject('locked'), (err) => err?.code === 'EISDIR');
    assert.deepEqual((await readJson(join(dir, 'projects-index.json'))).map((e) => e.id), ['locked']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // 2) 旧规则分片路径是目录：规范分片不存在时回退读取也必须抛错而不是返回 null
  const dir2 = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    const legacyDir = join(dir2, 'projects', legacyName('dirlegacy'));
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(dir2, 'projects-index.json'),
      JSON.stringify([{ id: 'dirlegacy', title: '旧路径被占用' }], null, 2),
      'utf8',
    );

    const store = createStore(dir2);
    await assert.rejects(store.getProject('dirlegacy'), (err) => err?.code === 'EISDIR');
  } finally {
    await rm(dir2, { recursive: true, force: true });
  }

  // 3) 索引与作业文件路径是目录：safeReadJson 必须抛出，不能当成空数据覆盖索引
  const dir3 = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir3, 'projects-index.json'), { recursive: true });
    await mkdir(join(dir3, 'jobs.json'), { recursive: true });
    const store = createStore(dir3);
    await assert.rejects(store.saveProject({ id: 'p_new', title: '不应写入' }), (err) => err?.code === 'EISDIR');
    await assert.rejects(store.listProjects(), (err) => err?.code === 'EISDIR');
    await assert.rejects(store.listJobs(), (err) => err?.code === 'EISDIR');
    assert.equal(existsSync(join(dir3, 'projects', canonicalName('p_new'))), false);
  } finally {
    await rm(dir3, { recursive: true, force: true });
  }
});

test('pr16 store: 无搬迁链，清洗后相同前缀的多个 ID 与超长 ID 均可独立读写删除', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    const ids = ['a_b', 'a/b', 'a:b', 'a+b', 'a b', 'a?b', 'A_B', 'a_b_'];
    const longIds = [`${'a'.repeat(85)}1`, `${'a'.repeat(85)}2`];
    const allIds = [...ids, ...longIds];
    const store = createStore(dir);
    for (const id of allIds) {
      await store.saveProject({ id, title: `标题-${id}` });
    }

    const canonicalNames = allIds.map(canonicalName);
    assert.equal(new Set(canonicalNames).size, allIds.length);
    const files = await listProjectFiles(dir);
    assert.equal(files.length, allIds.length);
    for (const name of canonicalNames) assert.equal(files.includes(name), true);
    // 超长 ID 的规范前缀被截断到 80 字符但哈希不同，仍可共存
    assert.equal(sanitize(longIds[0]).slice(0, 80), sanitize(longIds[1]).slice(0, 80));

    for (const id of allIds) {
      assert.equal((await store.getProject(id)).title, `标题-${id}`);
      assert.deepEqual(await findProjectFilesById(dir, id), [canonicalName(id)]);
    }
    assert.equal((await store.listProjects()).length, allIds.length);

    await store.updateProject('a/b', (cur) => ({ ...cur, title: '更新斜杠' }));
    assert.equal((await store.getProject('a/b')).title, '更新斜杠');
    assert.equal((await store.getProject('a_b')).title, '标题-a_b');

    assert.equal(await store.deleteProject('a:b'), true);
    assert.equal(await store.getProject('a:b'), null);
    assert.equal((await store.listProjects()).length, allIds.length - 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 规范分片损坏或非记录时不再回退旧规则分片，列表跳过，重新保存移入 .orphan 并清理旧分片', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const corruptRaw = '{ broken canonical';
    const nonRecordRaw = JSON.stringify(['not', 'a', 'record'], null, 2);
    const c1Legacy = join(dir, 'projects', legacyName('c1'));
    const c1Canonical = join(dir, 'projects', canonicalName('c1'));
    const c2Legacy = join(dir, 'projects', legacyName('c2'));
    const c2Canonical = join(dir, 'projects', canonicalName('c2'));
    await writeFile(c1Canonical, corruptRaw, 'utf8');
    await writeFile(c1Legacy, JSON.stringify({ id: 'c1', title: 'STALE-legacy' }, null, 2), 'utf8');
    await writeFile(c2Canonical, nonRecordRaw, 'utf8');
    await writeFile(c2Legacy, JSON.stringify({ id: 'c2', title: 'STALE-legacy-2' }, null, 2), 'utf8');
    await writeFile(
      join(dir, 'projects-index.json'),
      JSON.stringify([{ id: 'c1', title: '损坏条目' }, { id: 'c2', title: '非记录条目' }], null, 2),
      'utf8',
    );

    const store = createStore(dir);
    // 规范分片存在即以其为准：损坏/非记录时返回 null，绝不回退旧规则分片
    assert.equal(await store.getProject('c1'), null);
    assert.equal(await store.getProject('c2'), null);
    assert.deepEqual(await store.listProjects(), []);
    assert.equal(await store.updateProject('c1', (cur) => ({ ...cur, title: '不应写入' })), null);

    // 再次保存：损坏规范分片移入 .orphan，写入新规范分片并清理归属该 id 的旧规则分片
    await store.saveProject({ id: 'c1', title: '新记录一' });
    assert.equal((await store.getProject('c1')).title, '新记录一');
    assert.equal(await readFile(`${c1Canonical}.orphan`, 'utf8'), corruptRaw);
    assert.equal(existsSync(c1Legacy), false);

    await store.saveProject({ id: 'c2', title: '新记录二' });
    assert.equal((await store.getProject('c2')).title, '新记录二');
    assert.equal(await readFile(`${c2Canonical}.orphan`, 'utf8'), nonRecordRaw);
    assert.equal(existsSync(c2Legacy), false);

    const listed = await store.listProjects();
    assert.deepEqual(listed.map((p) => p.id).sort(), ['c1', 'c2']);
    const index = await readJson(join(dir, 'projects-index.json'));
    assert.deepEqual(index.map((e) => e.id).sort(), ['c1', 'c2']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 规范分片合法时优先于较旧旧规则分片，saveProject/updateProject 后清理旧分片', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    // keep 是 updater 不会覆盖的字段：若错误读取了 stale，keep 会暴露为 from-legacy
    const stale = { id: 'dual', title: 'STALE-legacy', keep: 'from-legacy', updatedAt: '2025-01-01T00:00:00.000Z' };
    const fresh = { id: 'dual', title: 'NEW-canonical', keep: 'from-canonical', updatedAt: '2026-01-01T00:00:00.000Z' };
    const legacyPath = join(dir, 'projects', legacyName('dual'));
    const canonicalPath = join(dir, 'projects', canonicalName('dual'));
    await writeFile(legacyPath, JSON.stringify(stale, null, 2), 'utf8');
    await writeFile(canonicalPath, JSON.stringify(fresh, null, 2), 'utf8');
    await writeFile(
      join(dir, 'projects-index.json'),
      JSON.stringify([{ id: 'dual', title: 'NEW-canonical' }], null, 2),
      'utf8',
    );

    const store = createStore(dir);
    // 读取优先规范分片：keep 来自规范版本而非旧规则版本
    assert.equal((await store.getProject('dual')).title, 'NEW-canonical');
    assert.equal((await store.getProject('dual')).keep, 'from-canonical');
    assert.equal((await store.listProjects())[0].title, 'NEW-canonical');
    assert.equal((await store.listProjects())[0].keep, 'from-canonical');

    // saveProject 整体替换项目（不复用旧字段），提交后清理同 id 旧规则分片
    await store.saveProject({ id: 'dual', title: 'SAVED' });
    assert.equal((await store.getProject('dual')).title, 'SAVED');
    assert.equal(existsSync(legacyPath), false);
    assert.equal((await readJson(canonicalPath)).title, 'SAVED');

    // 重新写回带 keep 的规范分片 fresh，并再次制造较旧旧规则分片 stale：
    // updateProject 必须基于规范版本更新（保留 keep=from-canonical）、提交后清理旧分片
    await writeFile(canonicalPath, JSON.stringify(fresh, null, 2), 'utf8');
    await writeFile(legacyPath, JSON.stringify(stale, null, 2), 'utf8');
    const updated = await store.updateProject('dual', (cur) => ({ ...cur, title: 'UPDATED' }));
    assert.equal(updated.title, 'UPDATED');
    assert.equal(updated.keep, 'from-canonical');
    assert.equal((await store.getProject('dual')).title, 'UPDATED');
    assert.equal((await store.getProject('dual')).keep, 'from-canonical');
    assert.equal(existsSync(legacyPath), false);
    assert.equal((await readJson(canonicalPath)).title, 'UPDATED');
    assert.equal((await readJson(canonicalPath)).keep, 'from-canonical');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 旧规则分片读取报错（EISDIR）时 saveProject/updateProject 在写入前拒绝且不留下半成功', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    // 1) updateProject：已有规范分片，旧规则路径被目录占用（读取报 EISDIR）
    const canonicalPath = join(dir, 'projects', canonicalName('s1u'));
    const original = { id: 's1u', title: 'OLD-canonical', updatedAt: '2025-01-01T00:00:00.000Z' };
    const originalRaw = `${JSON.stringify(original, null, 2)}\n`;
    await writeFile(canonicalPath, originalRaw, 'utf8');
    await mkdir(join(dir, 'projects', legacyName('s1u')), { recursive: true });
    const indexRaw = `${JSON.stringify([{ id: 's1u', title: 'OLD-canonical' }, { id: 'other', title: '其他' }], null, 2)}\n`;
    await writeFile(join(dir, 'projects-index.json'), indexRaw, 'utf8');

    const store = createStore(dir);
    await assert.rejects(
      store.updateProject('s1u', (cur) => ({ ...cur, title: 'NEW-should-not-commit' })),
      (err) => err?.code === 'EISDIR',
    );
    // 规范分片与索引保持原样：读取失败发生在任何写入之前
    assert.equal(await readFile(canonicalPath, 'utf8'), originalRaw);
    assert.equal(await readFile(join(dir, 'projects-index.json'), 'utf8'), indexRaw);
    assert.equal((await store.getProject('s1u')).title, 'OLD-canonical');

    // 2) saveProject：新 id 命中被目录占用的旧规则路径
    await mkdir(join(dir, 'projects', legacyName('s1n')), { recursive: true });
    await assert.rejects(
      store.saveProject({ id: 's1n', title: 'NEW-under' }),
      (err) => err?.code === 'EISDIR',
    );
    assert.equal(existsSync(join(dir, 'projects', canonicalName('s1n'))), false);
    assert.equal(await readFile(join(dir, 'projects-index.json'), 'utf8'), indexRaw);
    // 规范分片未创建，读取仍会因旧规则路径是目录而报错，且索引没有该条目
    await assert.rejects(store.getProject('s1n'), (err) => err?.code === 'EISDIR');
    assert.deepEqual((await readJson(join(dir, 'projects-index.json'))).map((e) => e.id), ['s1u', 'other']);

    // 3) 失败原因解除后可正常写入并更新索引
    await rm(join(dir, 'projects', legacyName('s1n')), { recursive: true, force: true });
    assert.equal(await store.getProject('s1n'), null);
    await store.saveProject({ id: 's1n', title: 'NEW-fixed' });
    assert.equal((await store.getProject('s1n')).title, 'NEW-fixed');
    assert.deepEqual(
      new Set((await readJson(join(dir, 'projects-index.json'))).map((e) => e.id)),
      new Set(['s1u', 'other', 's1n']),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 规范分片损坏且旧规则路径不可读（EISDIR）时 saveProject 不提前移走规范分片、不留半成功', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const canonicalPath = join(dir, 'projects', canonicalName('s1c'));
    const legacyPath = join(dir, 'projects', legacyName('s1c'));
    const corruptRaw = '{ broken canonical s1c';
    await writeFile(canonicalPath, corruptRaw, 'utf8');
    // 旧规则路径被目录占用：读取报 EISDIR
    await mkdir(legacyPath, { recursive: true });
    const indexRaw = `${JSON.stringify([{ id: 's1c', title: '损坏条目' }, { id: 'other', title: '其他' }], null, 2)}\n`;
    await writeFile(join(dir, 'projects-index.json'), indexRaw, 'utf8');

    const store = createStore(dir);
    await assert.rejects(
      store.saveProject({ id: 's1c', title: '不应提交' }),
      (err) => err?.code === 'EISDIR',
    );
    // 读取阶段失败发生在任何改名/写入之前：损坏的规范分片仍在原地，没有生成 .orphan
    assert.equal(existsSync(canonicalPath), true);
    assert.equal(await readFile(canonicalPath, 'utf8'), corruptRaw);
    assert.equal(existsSync(`${canonicalPath}.orphan`), false);
    // 索引未被改写
    assert.equal(await readFile(join(dir, 'projects-index.json'), 'utf8'), indexRaw);
    // 损坏规范分片仍在原地遮蔽旧规则路径：读取仍返回 null，未回退旧规则/未因规范分片消失而报错
    assert.equal(await store.getProject('s1c'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 删除时旧规则分片清理失败（EISDIR）则不半删除且规范分片保留最新记录，解除后可删净', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const legacyPath = join(dir, 'projects', legacyName('d1'));
    const canonicalPath = join(dir, 'projects', canonicalName('d1'));
    const fresh = { id: 'd1', title: 'NEW-canonical', updatedAt: '2026-01-01T00:00:00.000Z' };
    await writeFile(canonicalPath, JSON.stringify(fresh, null, 2), 'utf8');
    // 旧规则路径是目录（EISDIR）：读取/清理旧分片失败
    await mkdir(legacyPath, { recursive: true });
    const indexRaw = `${JSON.stringify([{ id: 'd1', title: 'NEW-canonical' }], null, 2)}\n`;
    await writeFile(join(dir, 'projects-index.json'), indexRaw, 'utf8');

    const store = createStore(dir);
    await assert.rejects(store.deleteProject('d1'), (err) => err?.code === 'EISDIR');
    // 旧分片步骤失败发生在规范分片删除之前：规范分片、索引与最新记录都保留，不回退旧数据
    assert.equal(existsSync(canonicalPath), true);
    assert.equal(await readFile(join(dir, 'projects-index.json'), 'utf8'), indexRaw);
    assert.equal((await store.getProject('d1')).title, 'NEW-canonical');
    assert.deepEqual((await store.listProjects()).map((p) => p.title), ['NEW-canonical']);

    // 失败原因解除后重试可删除干净
    await rm(legacyPath, { recursive: true, force: true });
    assert.equal(await store.deleteProject('d1'), true);
    assert.equal(existsSync(canonicalPath), false);
    assert.equal(existsSync(legacyPath), false);
    assert.equal(await store.getProject('d1'), null);
    assert.deepEqual(await store.listProjects(), []);
    assert.deepEqual(await readJson(join(dir, 'projects-index.json')), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 删除时规范分片路径不可读（EISDIR）不会先删有效旧规则分片，解除后可删净', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const canonicalPath = join(dir, 'projects', canonicalName('d2'));
    const legacyPath = join(dir, 'projects', legacyName('d2'));
    const legacyRaw = `${JSON.stringify({ id: 'd2', title: 'LEGACY-valid' }, null, 2)}\n`;
    await writeFile(legacyPath, legacyRaw, 'utf8');
    // 规范分片路径被目录占用：读取报 EISDIR
    await mkdir(canonicalPath, { recursive: true });
    const indexRaw = `${JSON.stringify([{ id: 'd2', title: 'LEGACY-valid' }, { id: 'other', title: '其他' }], null, 2)}\n`;
    await writeFile(join(dir, 'projects-index.json'), indexRaw, 'utf8');

    const store = createStore(dir);
    await assert.rejects(store.deleteProject('d2'), (err) => err?.code === 'EISDIR');
    // 读取阶段失败发生在任何 unlink 之前：有效的旧规则分片与索引保持原样
    assert.equal(existsSync(legacyPath), true);
    assert.equal(await readFile(legacyPath, 'utf8'), legacyRaw);
    assert.equal(await readFile(join(dir, 'projects-index.json'), 'utf8'), indexRaw);
    // 现状说明：规范分片路径是目录时读取该 id 直接抛 EISDIR
    await assert.rejects(store.getProject('d2'), (err) => err?.code === 'EISDIR');

    // 解除目录占用后可删净：旧规则分片被删、索引移除该 id、读取返回 null
    await rm(canonicalPath, { recursive: true, force: true });
    assert.equal(await store.deleteProject('d2'), true);
    assert.equal(existsSync(legacyPath), false);
    assert.equal(existsSync(canonicalPath), false);
    assert.deepEqual((await readJson(join(dir, 'projects-index.json'))).map((e) => e.id), ['other']);
    assert.equal(await store.getProject('d2'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: Windows 删除时旧规则分片被锁（EBUSY）不半删除，规范分片保留最新记录；解锁后重试删除干净', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const legacyPath = join(dir, 'projects', legacyName('d2'));
    const canonicalPath = join(dir, 'projects', canonicalName('d2'));
    await writeFile(canonicalPath, JSON.stringify({ id: 'd2', title: 'NEW-canonical' }, null, 2), 'utf8');
    await writeFile(legacyPath, JSON.stringify({ id: 'd2', title: 'STALE-legacy' }, null, 2), 'utf8');
    const indexRaw = `${JSON.stringify([{ id: 'd2', title: 'NEW-canonical' }], null, 2)}\n`;
    await writeFile(join(dir, 'projects-index.json'), indexRaw, 'utf8');

    const store = createStore(dir);
    await withWindowsLock(legacyPath, { ms: 600, share: 'read' }, async () => {
      await assert.rejects(store.deleteProject('d2'), (err) => ['EBUSY', 'EPERM', 'EACCES'].includes(err?.code));
      // 旧规则分片删除失败时规范分片尚未删除：最新记录与索引保持完整，不回退旧数据
      assert.equal(existsSync(canonicalPath), true);
      assert.equal(await readFile(join(dir, 'projects-index.json'), 'utf8'), indexRaw);
      assert.equal((await store.getProject('d2')).title, 'NEW-canonical');
      assert.deepEqual((await store.listProjects()).map((p) => p.title), ['NEW-canonical']);
    });
    assert.equal(await store.deleteProject('d2'), true);
    assert.equal(existsSync(canonicalPath), false);
    assert.equal(existsSync(legacyPath), false);
    assert.equal(await store.getProject('d2'), null);
    assert.deepEqual(await store.listProjects(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: 索引重建时规范分片文件存在（即使损坏）则跳过同 id 旧规则记录，与读取语义一致', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    await mkdir(join(dir, 'projects'), { recursive: true });
    const corruptRaw = '{ broken canonical';
    const corruptCanonical = join(dir, 'projects', canonicalName('r1'));
    const legacyPath = join(dir, 'projects', legacyName('r1'));
    await writeFile(corruptCanonical, corruptRaw, 'utf8');
    await writeFile(legacyPath, JSON.stringify({ id: 'r1', title: 'STALE-legacy' }, null, 2), 'utf8');

    const store = createStore(dir);
    // 索引缺失触发重建：r1 的规范文件名在目录中存在但损坏，旧规则记录不得进入索引
    assert.deepEqual(await store.listProjects(), []);
    assert.deepEqual(await readJson(join(dir, 'projects-index.json')), []);
    assert.equal(await store.getProject('r1'), null);
    // 旧规则记录只是不被采纳，不被误删；规范分片保持原样
    assert.equal(existsSync(legacyPath), true);
    assert.equal(await readFile(corruptCanonical, 'utf8'), corruptRaw);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: Windows 瞬态读取锁冲突（EBUSY）重试后读取成功', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    const store = createStore(dir);
    await store.saveProject({ id: 'locked_read', title: '原数据' });
    const filePath = join(dir, 'projects', canonicalName('locked_read'));
    await withWindowsLock(filePath, { ms: 150, share: 'none' }, async () => {
      const got = await store.getProject('locked_read');
      assert.equal(got?.title, '原数据');
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: Windows 索引瞬态独占锁下保存项目不丢既有索引条目', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    const store = createStore(dir);
    await store.saveProject({ id: 'p1', title: '项目一' });
    const indexPath = join(dir, 'projects-index.json');
    await withWindowsLock(indexPath, { ms: 150, share: 'none' }, async () => {
      await store.saveProject({ id: 'p2', title: '项目二' });
    });
    const index = await readJson(indexPath);
    assert.deepEqual(new Set(index.map((e) => e.id)), new Set(['p1', 'p2']));
    assert.equal((await store.getProject('p1')).title, '项目一');
    assert.equal((await store.getProject('p2')).title, '项目二');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: Windows 删除遇瞬态 EBUSY 重试后成功删除分片', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    const store = createStore(dir);
    await store.saveProject({ id: 'p1', title: '删除目标' });
    const filePath = join(dir, 'projects', canonicalName('p1'));
    await withWindowsLock(filePath, { ms: 150, share: 'read' }, async () => {
      assert.equal(await store.deleteProject('p1'), true);
    });
    assert.equal(existsSync(filePath), false);
    assert.equal(await store.getProject('p1'), null);
    assert.deepEqual(await store.listProjects(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pr16 store: Windows 删除遇持续 EBUSY 抛错，索引与分片保留；锁释放后可删除', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cvs-pr16-store-'));
  try {
    const store = createStore(dir);
    await store.saveProject({ id: 'p1', title: '删除目标' });
    const filePath = join(dir, 'projects', canonicalName('p1'));
    let failureCode = null;
    await withWindowsLock(filePath, { ms: 600, share: 'read' }, async () => {
      await assert.rejects(store.deleteProject('p1'), (err) => {
        failureCode = err?.code;
        return ['EBUSY', 'EPERM', 'EACCES'].includes(err?.code);
      });
      assert.equal(existsSync(filePath), true);
      assert.deepEqual((await readJson(join(dir, 'projects-index.json'))).map((e) => e.id), ['p1']);
    });
    assert.equal(['EBUSY', 'EPERM', 'EACCES'].includes(failureCode), true);
    assert.equal(await store.deleteProject('p1'), true);
    assert.equal(existsSync(filePath), false);
    assert.deepEqual(await store.listProjects(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
