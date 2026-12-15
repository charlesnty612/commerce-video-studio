---
name: commerce-studio
description: 协助用户在「带货快拍（commerce-video-studio）」MiniApp 中创建带货项目、解读商品并套用创意企划、设计黄金 3 秒开头、润色大白话分镜台词、执行电商违禁词合规预检，并在用户明确确认后发起锁品首/尾帧、成片生成或单镜重抽。
---

# 带货快拍（Commerce Video Studio）协作技能

当用户希望在「带货快拍」工作台里策划短视频带货方案、解读商品、修改分镜或生成成片时，请使用托管 MCP 服务 `commerce` 提供的以下核心工具（完整工具清单以 MCP `tools/list` 返回为准）。

## 工具清单

1. `commerce_list_scenes`（只读）：查看 8 大带货场景配方、每套玩法变体与爆款参考模板，帮助新手挑选最匹配的玩法。
2. `commerce_list_projects`（只读）：查看当前工作台中的所有带货项目及生成任务状态。
3. `commerce_get_project`（只读）：读取指定项目的 Product DNA、创意企划、黄金 3 秒钩子、分镜运镜与台词、口播节奏、合规检测结果、每镜生成状态与成片路径。
4. `commerce_create_project`：为用户新建带货项目（可指定场景 `sceneId`、预设 `presetId`、玩法 `workflowOptionId`、成片模式 `productionMode`、商品名、卖点、目标人群与时长），并按「场景 × 玩法」自动生成差异化初始分镜。
5. `commerce_analyze_product`：对已上传的商品图做视觉解读，产出 Product DNA（品类、锁品外观锚点、痛点场景、抓人特写、卖点、人群、推荐场景），并生成 4 张可直接开拍的创意企划卡。会调用内置商品识图模型。
6. `commerce_apply_pitch`：一键套用指定创意企划卡（`pitchId`）或切换场景玩法 / 单多镜模式，自动重建差异化分镜并重算口播节奏与合规状态，不消耗视频额度。
7. `commerce_update_script`：更新项目的黄金 3 秒开头、各镜文案/运镜以及发布标题与话题标签。`shots` 为**按分镜 `id` 的增量更新**（`id` 来自 `commerce_get_project`），只传要改的字段（`role` / `seconds` / `visualCn` / `cameraHint` / `voiceover` / `onScreenText`），未传字段保留原值；未知 `id` 忽略，不会新增/删除/重排分镜（缺 `id` 时按位置对应现有分镜，不推荐，建议始终传 `id`）。删除分镜用 `deletedShotIds`（至少保留 1 个分镜，删后自动重排 `order` 并重算总时长）或 `commerce_manage_workbench(action:"remove_shot", shotId)`；新增分镜用 `commerce_manage_workbench(action:"add_shot")`；重排/裁剪用 `commerce_edit_shots`。修改后自动重算口播节奏与合规结果，并实时同步到前端页面。
8. `commerce_check_compliance`（只读）：扫描指定文案或当前项目台词中的广告法极限词、医疗功效红线、虚假承诺和站外导流词，并给出安全替换建议。
9. `commerce_start_generation`（**会消耗额度**）：触发锁品首/尾帧生图（`target: "lock_frame"`，可选 `slot: "first" | "last"`）或视频成片生成（`target: "video"`，可选 `tier` 与 `productionMode: "single" | "multi_shot"`）。
10. `commerce_regenerate_shot`（**会消耗额度**）：多镜模式下只重抽指定分镜（`shotId`），保留其它分镜已生成素材，完成后自动重新拼接成片，异步返回 `jobId`。

## 协作规范

- **小白友好原则**：向用户展示分镜和台词时，一律使用清晰易懂的中文大白话，不要把底层英文结构化提示词直接甩给用户；需要说明运镜时用「镜头怎么动」来描述。
- **先解读再策划**：用户上传商品图后，先用 `commerce_analyze_product` 拿到 Product DNA 与 4 张企划卡，用一两句话概括每张卡的场景、角度和钩子，让用户挑方向后调用 `commerce_apply_pitch` 套用，再按需微调脚本。
- **节奏与合规双检**：改写口播后主动调用 `commerce_check_compliance` 确认零高风险违禁词，并检查每镜 `pacing.status`，出现 `overflow` 时提示用户精简台词而不是拉长镜头。
- **费用确认红线**：`commerce_start_generation` 与 `commerce_regenerate_shot` 都会实际调用内置图像/视频模型并消耗用户的 MiniMax 额度（视频生成可能需要数分钟）。**在没有得到用户明确说“开始生成”“确认生成”“重抽这一镜”之前，绝不擅自调用这两个工具。** 调用前必须一句话说清「会消耗额度」和「大概耗时」。
- **重抽不越权**：`commerce_regenerate_shot` 只允许改单镜，不得用它批量重刷整片；用户只想换某镜台词/花字或微调画面描述时，先用 `commerce_update_script` 传带 `id` 的 `shots` 增量修改对应字段（不影响其它分镜），确认仍不满意再提议重抽。
- **异步回报**：调用生成类工具后会立即返回 `jobId`，随后请告知用户已在后台排队，并可通过 `commerce_get_project` 查看最新进度、每镜生成状态与成片路径。
