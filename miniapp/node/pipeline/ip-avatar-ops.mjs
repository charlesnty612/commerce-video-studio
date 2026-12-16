import {
  IP_AVATAR_POSES,
  buildIpAvatarPrompt,
  decorateShotsForIpTalk,
  getIpAvatarStyle,
  normalizeIpAvatar,
} from '../ip-avatar.mjs';

/** 数字人 IP 工坊与绑定流程（从 pipeline.mjs 抽离，行为保持不变）。 */
export function createIpAvatarHandlers({ store, mediaStore, matrix, assetHandlers, updateScript, uploadFrameUrl }) {
  /**
   * v2.4 数字人 IP 工坊：基于用户上传的 1-4 张真人照片调用 H3 Image 生成形神兼备的网感定妆候选图，
   * 可选直接保存为可复用 `model` 资产（数字人 IP 档案）。
   */
  async function generateIpAvatar(input = {}) {
    const sourceMediaIds = Array.isArray(input.sourceMediaIds)
      ? input.sourceMediaIds.map((id) => String(id || '').trim()).filter(Boolean).slice(0, 4)
      : [];
    const sourcePhotos = [];
    const refUrls = [];
    for (const mid of sourceMediaIds) {
      const meta = await mediaStore.getMeta(mid);
      if (!meta || meta.kind !== 'image') continue;
      sourcePhotos.push({
        id: meta.id,
        kind: meta.kind,
        filename: meta.filename,
        mimeType: meta.mimeType,
        bytes: meta.bytes,
        url: meta.url || `/api/media/${meta.id}`,
      });
      const uploadedUrl = await uploadFrameUrl(meta.id);
      if (uploadedUrl) refUrls.push(uploadedUrl);
    }
    if (!sourcePhotos.length || !refUrls.length) {
      throw Object.assign(new Error('请先上传至少 1 张有效的本人照片'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    let voiceSampleMedia = null;
    if (input.voiceSampleMediaId) {
      const vm = await mediaStore.getMeta(String(input.voiceSampleMediaId).trim());
      if (!vm || vm.kind !== 'audio') {
        throw Object.assign(new Error('音色样本必须是已上传的音频文件'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      voiceSampleMedia = {
        id: vm.id,
        kind: vm.kind,
        filename: vm.filename,
        mimeType: vm.mimeType,
        bytes: vm.bytes,
        url: vm.url || `/api/media/${vm.id}`,
      };
    }

    const style = getIpAvatarStyle(input.styleId || 'studio_founder');
    const ratio = String(input.ratio || '9:16').trim();
    const generatePosePack = Boolean(input.generatePosePack);
    const validPoses = new Set(IP_AVATAR_POSES.map((p) => p.id));
    const singlePose = validPoses.has(input.pose) ? input.pose : 'talking_head';
    const plan = generatePosePack
      ? IP_AVATAR_POSES.map((p, idx) => ({ pose: p.id, poseLabel: p.label, variantIndex: idx }))
      : Array.from(
          { length: Math.min(3, Math.max(1, Number(input.count) || 2)) },
          (_, idx) => ({ pose: singlePose, poseLabel: IP_AVATAR_POSES.find((p) => p.id === singlePose)?.label || singlePose, variantIndex: idx }),
        );

    const candidates = [];
    const posePack = {};
    for (const item of plan) {
      const prompt = buildIpAvatarPrompt({
        styleId: style.id,
        personaNotes: input.personaNotes || '',
        appearanceNotes: input.appearanceNotes || '',
        pose: item.pose,
        ratio,
        variantIndex: item.variantIndex,
      });
      const img = await matrix.generateImage({
        prompt,
        ratio,
        resolution: '2K',
        referenceImageUrls: refUrls,
        projectId: input.projectId || 'ip_avatars',
      });
      const cand = {
        id: img.id,
        kind: 'image',
        filename: img.filename,
        mimeType: img.mimeType,
        bytes: img.bytes,
        url: img.url || `/api/media/${img.id}`,
        styleId: style.id,
        styleLabel: style.label,
        pose: item.pose,
        poseLabel: item.poseLabel,
        variantIndex: item.variantIndex,
      };
      candidates.push(cand);
      if (generatePosePack && !posePack[item.pose]) {
        posePack[item.pose] = cand;
      }
    }

    const pickIdx = Math.min(candidates.length - 1, Math.max(0, Number(input.selectedIndex) || 0));
    const primaryMedia = generatePosePack ? (posePack.talking_head ?? candidates[0]) : candidates[pickIdx];
    const secondaryMedia = generatePosePack
      ? (posePack.holding_product ?? candidates[1] ?? null)
      : (candidates[pickIdx === 0 ? 1 : 0] ?? null);
    if (!generatePosePack && primaryMedia) {
      posePack[singlePose] = primaryMedia;
      if (secondaryMedia && singlePose === 'talking_head') {
        posePack.holding_product = secondaryMedia;
      }
    }

    let asset = null;
    if (input.saveAsAsset !== false && candidates.length) {
      asset = await assetHandlers.saveAsset({
        type: 'model',
        name: String(input.name || `${style.label} · 我的数字人IP`).trim(),
        styleId: style.id,
        style: style.label,
        personaNotes: input.personaNotes || '',
        appearanceNotes: input.appearanceNotes || '',
        catchphrases: input.catchphrases || [],
        voiceId: input.voiceId || 'male-qn-qingse',
        voiceEmotion: input.voiceEmotion || 'happy',
        avatarMedia: primaryMedia,
        secondaryPoseMedia: secondaryMedia,
        posePack,
        sourcePhotos,
        voiceSampleMedia,
        isDigitalHuman: true,
      });
    }

    return {
      ok: true,
      style,
      generatePosePack,
      posePack: asset?.payload?.posePack ?? posePack,
      candidates,
      sourcePhotos,
      voiceSampleMedia,
      asset,
    };
  }

  /**
   * 将数字人 IP 档案绑定到项目，可选自动为分镜注入 IP 口播 + A/B-Roll 防站桩运镜提示。
   */
  async function bindIpAvatar(projectId, input = {}) {
    const project = await store.getProject(projectId);
    if (!project) throw Object.assign(new Error('项目不存在'), { code: 'NOT_FOUND' });

    let ipAvatar = null;
    let boundAsset = null;
    if (input.assetId) {
      const targetAsset = await store.getAsset(input.assetId);
      if (!targetAsset) {
        throw Object.assign(new Error('数字人 IP 资产不存在'), { code: 'NOT_FOUND', status: 404 });
      }
      if (targetAsset.type !== 'model') {
        throw Object.assign(new Error('仅支持绑定数字人/出镜人设（model）类型资产'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      const tp = targetAsset.payload || {};
      const hasDigitalMedia = Boolean(
        tp.avatarMedia?.id
        || tp.posePack?.talking_head?.id
        || tp.posePack?.holding_product?.id
        || tp.posePack?.side_interact?.id,
      );
      if (tp.isDigitalHuman === false || !hasDigitalMedia) {
        throw Object.assign(new Error('该出镜人设资产缺少数字人定妆照，请先生成数字人 IP 定妆照后再绑定'), {
          code: 'INVALID_ARGUMENTS',
          status: 400,
        });
      }
      const res = await assetHandlers.applyAssetToProject(projectId, input.assetId);
      boundAsset = res.asset;
      ipAvatar = res.project?.ipAvatar ?? null;
    } else if (input.ipAvatar && typeof input.ipAvatar === 'object') {
      ipAvatar = normalizeIpAvatar(input.ipAvatar);
      if (ipAvatar.avatarMedia?.id && !(await mediaStore.getMeta(ipAvatar.avatarMedia.id))) {
        throw Object.assign(new Error('数字人定妆照媒体不存在'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      if (ipAvatar.voiceSampleMedia?.id && !(await mediaStore.getMeta(ipAvatar.voiceSampleMedia.id))) {
        throw Object.assign(new Error('数字人音色样本媒体不存在'), { code: 'INVALID_ARGUMENTS', status: 400 });
      }
      const patch = {
        ipAvatar,
        voiceId: ipAvatar.voiceId || project.voiceId,
        voiceEmotion: ipAvatar.voiceEmotion || project.voiceEmotion,
      };
      if (ipAvatar.avatarMedia) patch.lockFrame = ipAvatar.avatarMedia;
      if (ipAvatar.appearanceNotes || ipAvatar.personaNotes) {
        patch.modelAppearanceNotes = [ipAvatar.appearanceNotes, ipAvatar.personaNotes].filter(Boolean).join('；');
      }
      await updateScript(projectId, patch);
    } else {
      throw Object.assign(new Error('请提供 assetId 或 ipAvatar 对象'), { code: 'INVALID_ARGUMENTS', status: 400 });
    }

    let latest = await store.getProject(projectId);
    if (input.applyAbRoll && ipAvatar && Array.isArray(latest?.shots) && latest.shots.length) {
      const decorated = decorateShotsForIpTalk(latest.shots, ipAvatar, latest.productName);
      latest = await updateScript(projectId, { shots: decorated });
    }

    return { ok: true, project: latest, asset: boundAsset, ipAvatar: latest?.ipAvatar ?? ipAvatar };
  }

  return { generateIpAvatar, bindIpAvatar };
}
