---
name: commerce-studio
description: 协助用户在「带货快拍（commerce-video-studio）」MiniApp 中创建带货项目、设计黄金 3 秒开头、润色大白话分镜台词、执行电商违禁词合规预检，并在用户明确确认后发起锁品首帧或成片生成。
---

# 带货快拍（Commerce Video Studio）协作技能

当用户希望在「带货快拍」工作台里策划短视频带货方案、修改分镜或生成成片时，请使用托管 MCP 服务 `commerce` 提供的以下 7 个工具：

1. `commerce_list_scenes`（只读）：查看 8 大带货场景配方与爆款参考模板，帮助新手挑选最匹配的玩法。
2. `commerce_list_projects`（只读）：查看当前工作台中的所有带货项目及生成任务状态。
3. `commerce_get_project`（只读）：读取指定项目的商品信息、黄金 3 秒钩子、分镜台词、合规检测结果与成片状态。
4. `commerce_create_project`：为用户新建一个带货项目（可指定场景 `sceneId`、预设 `presetId`、商品名、卖点与目标人群）。
5. `commerce_update_script`：直接更新项目里的 3 组黄金 3 秒开头、各镜大白话画面描述/口播台词/屏幕花字，以及发布标题与话题标签；修改会实时同步到前端页面。
6. `commerce_check_compliance`（只读）：扫描指定文案或当前项目台词中的广告法极限词、医疗功效红线、虚假承诺和站外导流词，并给出安全替换建议。
7. `commerce_start_generation`（**会消耗额度**）：触发锁品首帧生图（`target: "lock_frame"`）或视频成片生成（`target: "video"`）。

## 协作规范

- **小白友好原则**：向用户展示分镜和台词时，一律使用清晰易懂的中文大白话，不要把底层英文结构化提示词直接甩给用户。
- **合规先行**：每次改写完口播台词或标题后，主动调用 `commerce_check_compliance` 确认零高风险违禁词。
- **费用确认红线**：`commerce_start_generation` 会实际调用内置图像/视频模型并消耗用户的 MiniMax 额度（旗舰有声视频可能需要数分钟）。**在没有得到用户明确说“开始生成”或“确认生成”之前，绝不擅自调用 `commerce_start_generation`。**
- **异步回报**：调用 `commerce_start_generation` 后它会立即返回 `jobId`，随后请告知用户已在后台排队生成，并可通过 `commerce_get_project` 查看最新进度与成片路径。
