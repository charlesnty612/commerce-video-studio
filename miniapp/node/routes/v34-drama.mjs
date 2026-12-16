/**
 * v3.4 短剧带货专属 REST 路由模块（面向小白 3 步短剧工作台 & H3 分段一致性管线）。
 */
export async function handleV34DramaRoutes({
  req,
  res,
  path,
  readJsonBody,
  sendJson,
  pipeline,
}) {
  const drama = pipeline?.dramaEngine;
  if (!drama) return false;

  if (path === '/api/drama/templates' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, ...drama.listTemplates() });
    return true;
  }

  if (path === '/api/drama/projects' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const project = await drama.createDramaProject(body ?? {});
    sendJson(res, 201, { ok: true, project });
    return true;
  }

  if (path === '/api/drama/dialogue/trim' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const result = drama.trimDialogue({
      dialogue: body?.dialogue || [],
      durationSec: Number(body?.durationSec) || 10,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const updateMatch = /^\/api\/drama\/projects\/([A-Za-z0-9_-]+)$/.exec(path);
  if (updateMatch && req.method === 'PUT') {
    const body = await readJsonBody(req);
    const project = await drama.updateDramaProject(updateMatch[1], body ?? {});
    sendJson(res, 200, { ok: true, project });
    return true;
  }

  const anchorsMatch = /^\/api\/drama\/projects\/([A-Za-z0-9_-]+)\/anchors$/.exec(path);
  if (anchorsMatch && req.method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    const result = await drama.generateDramaAnchors(anchorsMatch[1], {
      target: body?.target || 'all',
      castId: body?.castId || '',
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const segMatch = /^\/api\/drama\/projects\/([A-Za-z0-9_-]+)\/segments\/(\d+)\/generate$/.exec(path);
  if (segMatch && req.method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    const result = await drama.generateDramaSegment(segMatch[1], Number(segMatch[2]), {
      force: body?.force !== false,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const produceMatch = /^\/api\/drama\/projects\/([A-Za-z0-9_-]+)\/produce$/.exec(path);
  if (produceMatch && req.method === 'POST') {
    const result = await drama.runFullDramaProduction(produceMatch[1]);
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const remixMatch = /^\/api\/drama\/projects\/([A-Za-z0-9_-]+)\/remix-hooks$/.exec(path);
  if (remixMatch && req.method === 'POST') {
    const body = await readJsonBody(req).catch(() => ({}));
    const result = await drama.remixDramaHooks(remixMatch[1], {
      hooks: body?.hooks || [],
    });
    sendJson(res, 201, result);
    return true;
  }

  return false;
}
