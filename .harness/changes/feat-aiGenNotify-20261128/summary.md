# feat-aiGenNotify-20261128「AI 文生图·生成完成通知」

- 类型：feat
- 创建：2026-11-28（北京）
- 状态：编码完成，待部署验证（含云端：aiTextToImage 重新部署 + 定时触发器 + 新集合）
- HITL①：用户拍板实现"制作完成通知"彩蛋（用户提交生图任务后可离开，完成即推送）

## 前置条件（依赖）

- 用户在公共模板库**选用「制作完成通知」模板**（关键词选：任务名称、完成时间、温馨提示），
  记录模板 ID 与关键词编号
- 前端 `AI_GEN_TPL_ID` 常量填入模板 ID；云函数环境变量 `AI_GEN_TEMPLATE_ID` 同值
- 未配置时全链路优雅降级：不请求订阅、不落库推送，现有轮询体验完全不变

## 方案要点

1. **服务端补完**（关键架构变化）：原流程"结果落盘"靠前端轮询驱动，用户离开即丢失
   （ResultImage 1h 过期）。现 submit 时任务落库（`ai_gen_jobs` 集合，_id=JobId），云函数
   每分钟定时触发（config.json trigger）扫描 running 任务 → 查混元接口 → done 则
   下载/存云存储/更新记录 → 已订阅用户推送完成通知（落地页带 taskId 直接恢复查看）。
2. **原子认领防重复落盘**：running→storing 原子转移，前端轮询与定时器谁先认领谁落盘，
   另一方读记录复用 fileID；running 超 2 小时标记失效。
3. **订阅时机**：startGenerate 点击链路最前端 requestSubscribeMessage（一次性订阅，
   授权一次推一条；每次生成前重新授权即续上），拒绝则静默照常生成。

## 改动清单

- `cloudfunctions/aiTextToImage/index.js`：COL_JOBS/AI_GEN_TEMPLATE_ID/JOB_STALE_MS 常量、
  db 句柄；Timer/tick 分发；submit 落库；queryTask done 分支原子认领 + 记录同步；
  新增 `processJobs()` / `notifyDone()`（thing1=AI画作《prompt截断》 time2=完成时间
  thing3=引导语，**字段编号须按所选模板调整**，代码有醒目注释）
- `cloudfunctions/aiTextToImage/config.json`（新增，**gitignored 注意同步**）：
  openapi 权限 subscribeMessage.send + 每分钟定时触发器
- `pkgAi/pages/aiTextToImage/aiTextToImage.js`：AI_GEN_TPL_ID 常量；startGenerate 前置
  订阅请求并透传 subscribePush；onLoad 支持 taskId 落地恢复（恢复轮询/展示）

## 已执行验证

- `node --check` 云函数 + 前端通过；config.json 合法
- 符号接线自检 11 项全过（processJobs/notifyDone/原子认领/Timer 分发/落地恢复/透传）

## 部署清单（HITL④）

1. 控制台手动创建集合 `ai_gen_jobs`（无需索引，量小）
2. 选用「制作完成通知」模板 → 填前端 AI_GEN_TPL_ID + 云函数 env AI_GEN_TEMPLATE_ID
   → 按所选关键词编号调整 notifyDone 的 data 字段名 → 重新部署 aiTextToImage
   （config.json 触发器/权限随部署生效，gitignored 勿漏同步）
3. 真机：授权后提交生图 → 立即退出页面 → 收到推送 → 点卡片落地恢复查看作品；
   不授权 → 一切如旧（页面内轮询）；留在页面 → 轮询完成，无重复存图

## 风险与说明

- 每分钟触发器 = 1440 次调用/天（轻量函数，成本可忽略；量级上来后再调间隔）
- 一次性订阅"授权一次推一条"——每次生成前重新授权的设计即为此
