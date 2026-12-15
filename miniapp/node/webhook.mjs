/**
 * v3.3 Webhook 通知模块（支持飞书 / 企业微信 / 钉钉 / 通用 JSON）。
 * 批量或定时任务完成后自动推送成片状态与交付 ZIP 下载路径。
 */

export const WEBHOOK_CHANNELS = Object.freeze([
  { id: 'feishu', label: '飞书机器人 Webhook' },
  { id: 'wecom', label: '企业微信机器人 Webhook' },
  { id: 'dingtalk', label: '钉钉机器人 Webhook' },
  { id: 'generic', label: '通用 JSON Webhook' },
]);

export function normalizeWebhookChannel(channel) {
  const val = String(channel || '').trim().toLowerCase();
  if (val === 'feishu' || val === 'wecom' || val === 'dingtalk' || val === 'generic') return val;
  return 'generic';
}

export function validateWebhookUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) throw Object.assign(new Error('Webhook URL 不能为空'), { code: 'INVALID_ARGUMENTS', status: 400 });
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw Object.assign(new Error('Webhook URL 格式无效'), { code: 'INVALID_ARGUMENTS', status: 400 });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Object.assign(new Error('Webhook URL 仅支持 http/https 协议'), { code: 'INVALID_ARGUMENTS', status: 400 });
  }
  return parsed.toString();
}

export function formatWebhookPayload(channel = 'generic', event = {}) {
  const ch = normalizeWebhookChannel(channel);
  const title = String(event.title || '带货快拍任务通知').trim();
  const status = String(event.status || 'completed').trim();
  const summary = String(event.summary || '').trim();
  const bundlePath = String(event.bundlePath || '').trim();
  const lines = [
    `【带货快拍】${title}`,
    `状态：${status}`,
    summary ? `摘要：${summary}` : '',
    bundlePath ? `交付包路径：${bundlePath}` : '',
  ].filter(Boolean);
  const textBody = lines.join('\n');

  if (ch === 'feishu') {
    return {
      msg_type: 'text',
      content: { text: textBody },
    };
  }
  if (ch === 'wecom') {
    return {
      msgtype: 'markdown',
      markdown: {
        content: `### 【带货快拍】${title}\n> 状态：**${status}**\n${summary ? `> 摘要：${summary}\n` : ''}${bundlePath ? `> 交付包：\`${bundlePath}\`` : ''}`,
      },
    };
  }
  if (ch === 'dingtalk') {
    return {
      msgtype: 'markdown',
      markdown: {
        title: `【带货快拍】${title}`,
        text: `#### 【带货快拍】${title}\n- 状态：${status}\n${summary ? `- 摘要：${summary}\n` : ''}${bundlePath ? `- 交付包：${bundlePath}` : ''}`,
      },
    };
  }
  return {
    source: 'commerce-video-studio',
    title,
    status,
    summary,
    bundlePath: bundlePath || null,
    timestamp: new Date().toISOString(),
  };
}

export async function sendWebhookNotification({
  url,
  channel = 'generic',
  event = {},
  dryRun = false,
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const validUrl = validateWebhookUrl(url);
  const normalizedChannel = normalizeWebhookChannel(channel);
  const payload = formatWebhookPayload(normalizedChannel, event);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      channel: normalizedChannel,
      url: validUrl,
      payload,
    };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(500, Number(timeoutMs) || 5000));
  try {
    const res = await fetchImpl(validUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    return {
      ok: res.ok,
      status: res.status,
      channel: normalizedChannel,
      url: validUrl,
      payload,
    };
  } finally {
    clearTimeout(timer);
  }
}
