// cloudfunctions/aiTextToImage/index.js
// AI 文生图云函数 —— 腾讯混元生图 3.0（异步双 action）+ TokenHub 视觉模型辅助写 prompt
//
// 定位：顶级流量入口。差异化在于用视觉模型看参考图 / 模糊需求
//      自动写专业 prompt，再交混元 3.0 生图——降低"不会写 prompt"的摩擦。
//
// 四个 action（单云函数承载，对齐 aiUpscale 异步模式 + aiOutpaint 诚信 / 限流约定）：
//   action:'submit'（默认）: 收 prompt + 参考图(≤1) + 比例 → 内容安全 → 限流 → SubmitHunyuanImageJob → 返 JobId
//   action:'query':         按 JobId 轮询 QueryHunyuanImageJob → running / done(下载结果存云存储返 fileID) / fail
//   action:'quota':         只读当日已用次数（前端进页面展示额度条），不计数
//   action:'enhancePrompt': 视觉模型辅助写 prompt（看可选参考图 + 模糊需求 → 专业生图 prompt），不限流
//
// 接口字段（以官方 API 实测为准，非 spec 字面）：
//   SubmitHunyuanImageJob({ Prompt, ContentImage:{ImageUrl}(单参考图,可选), Resolution, Revise:1, LogoAdd:1 }) → { JobId }
//   QueryHunyuanImageJob({ JobId }) → { JobStatusCode('1'等待/'2'运行/'4'失败/'5'完成), JobStatusMsg,
//                                       JobErrorCode, JobErrorMsg, ResultImage(Url 数组, 1h 有效), RevisedPrompt(数组) }
//   注意：异步任务接口无 RspImgType 参数，ResultImage 恒为 Url 数组且 1h 过期 → done 时必须下载 + 存自己云存储返 fileID。
//   迁移注：SDK 4.1.x 已删除 aiart.SubmitTextToImageJob（旧 aiart 产品只剩 TextToImagePro 系），
//   混元生图任务归 hunyuan 产品（2026-10 对 4.1.331 实测方法存在性后迁移）；
//   且该接口官方仅支持 ap-guangzhou 地域（与全局 TENCENTCLOUD_REGION 解耦，newClient 内钉死）。
//
// 诚信约定（对齐 aiCaption / aiOutpaint）：
//   1. TokenHub API Key 未配置 → enhance 返 demo:true（前端标注"示例"）；
//      腾讯云密钥未配置 → submit 返 demo:true（不轮询不伪造图）；query 不应在 demo 态被调用。
//   2. 已配置但调用 / 解析失败 → success:false + 归一化错误，绝不静默伪造生成图。
//
// 内容安全双层：参考图走 assertImageSafe（imgSecCheck）；prompt 文本走服务端 msgSecCheck（assertTextSafe）。
//   违规 → 标准化提示，绝不暴露 label / 原因；服务异常 FAIL_OPEN 放行（腾讯侧仍会兜底拒违规）。
// 合规：LogoAdd=1 保持默认（结果图"图片由 AI 生成"水印，深度合成类目义务，不隐藏）。
// 限流：featureKey='text2img'，每功能独立计数；限额走环境变量 RATE_LIMIT_DAILY（缺省 20）。
//      仅 submit 计数（query 轮询 / enhance 辅助不消耗生图额度）。时区：云函数跑 UTC，按日计数用北京时间。
// 模型：prompt 辅助原用 hunyuan-vision，已下线（2026-10）→ TokenHub hy-vision-2.0-instruct（见 tokenhub.js）；
//      生图走 hunyuan 产品（SubmitHunyuanImageJob），与 TokenHub 迁移无关。

const cloud = require('wx-server-sdk');
const https = require('https');
const http = require('http');
const tencentcloud = require('tencentcloud-sdk-nodejs');
const secret = require('./cloud-secret');
const tokenhub = require('./tokenhub');
const contentCheck = require('./content-check');
const rateLimiter = require('./rate-limiter');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

const HunyuanClient = tencentcloud.hunyuan.v20230901.Client; // 混元生图 3.0（SDK 4.1.x 起生图任务从 aiart 迁至 hunyuan 产品）
const FEATURE_KEY = 'text2img';

// 比例 → 官方尺寸列表中的合法 Resolution（均为 API 文档「尺寸列表」内取值）
const RATIO_RESOLUTION = {
  '1:1': '1024:1024',
  '4:3': '1024:768',
  '3:4': '768:1024',
  '16:9': '1280:720',
  '9:16': '720:1280'
};
const DEFAULT_RESOLUTION = '1024:1024';
const MAX_REFERENCES = 1; // 新接口参考图为单个 ContentImage（原 Images 数组能力收窄，多选时仅第一张生效）
const MAX_PROMPT_LEN = 2000; // 送检 / 透传上限（API 上限 8192，前端输入框已限更短）

// 生成完成通知（订阅消息）+ 任务落库（定时补完，2026-11-28）
// 集合 ai_gen_jobs 需在云开发控制台手动创建；模板 ID 用环境变量 AI_GEN_TEMPLATE_ID
const COL_JOBS = 'ai_gen_jobs';
const AI_GEN_TEMPLATE_ID = (process.env.AI_GEN_TEMPLATE_ID || '').trim();
const JOB_STALE_MS = 2 * 3600 * 1000; // running 超过 2 小时视为失效

/**
 * AI 文生图主入口
 * @param {Object} event
 *   - action:'submit'（默认）: { prompt, referenceFileIDs?, ratio?, subscribePush? }
 *       subscribePush=1 表示用户已授权"生成完成通知"（完成时推送订阅消息）
 *   - action:'query':         { taskId }
 *   - action:'quota':         无参
 *   - action:'enhancePrompt': { idea?, referenceFileIDs? }
 *   - 定时触发（event.Type==='Timer' 或 action:'tick'）: 扫描 running 任务补完落盘 + 推送
 * @returns {Object}
 *   submit → { success, taskId?, demo?, used?, limit? | error?, errorCode? }
 *   query  → { success, status:'running'|'done'|'fail', fileID?, error?, errorCode? }
 *   quota  → { success, used, limit, demo? }
 *   enhance→ { success, prompt?, demo? | error? }
 */
exports.main = async (event, context) => {
  // 定时触发器（config.json 每分钟）：扫描未完成任务 → 补完落盘 → 已订阅用户推送完成通知
  if (event.Type === 'Timer' || event.action === 'tick') {
    return await processJobs();
  }
  const action = event.action || 'submit';

  // ---- 只读额度查询（不计数、不消耗） ----
  if (action === 'quota') {
    const wxCtxQ = cloud.getWXContext();
    const openidQ = wxCtxQ && wxCtxQ.OPENID;
    if (!secret.getCredentials().available) {
      return { success: true, demo: true, used: 0, limit: rateLimiter.resolveLimit() };
    }
    return await rateLimiter.queryQuota(openidQ, FEATURE_KEY, cloud);
  }

  if (action === 'query') {
    return await queryTask(event);
  }

  if (action === 'enhancePrompt') {
    return await enhancePrompt(event);
  }

  return await submitTask(event);
};

// ============================================================
// submit：提交文生图任务
// ============================================================
async function submitTask(event) {
  const { prompt, referenceFileIDs, ratio } = event;

  try {
    // 1. 参数校验
    const promptText = String(prompt || '').trim();
    if (!promptText) {
      return { success: false, error: '请输入提示词' };
    }
    if (promptText.length > MAX_PROMPT_LEN) {
      return { success: false, error: '提示词过长，请精简后重试' };
    }

    const wxCtx = cloud.getWXContext();
    const openid = wxCtx && wxCtx.OPENID;

    // 2. 密钥未配置 → demo（不轮询、不伪造图，前端标注"示例"）
    const cred = secret.getCredentials();
    if (!cred.available) {
      return { success: true, demo: true };
    }

    // 3. 参考图：每张 downloadFile + 服务端 imgSecCheck + getTempFileURL → 组装 ContentImage（公网 Url，单张）
    const refs = Array.isArray(referenceFileIDs) ? referenceFileIDs.slice(0, MAX_REFERENCES) : [];
    const imageUrls = [];
    for (const refFileID of refs) {
      if (!refFileID) continue;
      const dl = await cloud.downloadFile({ fileID: refFileID });
      await contentCheck.assertImageSafe(dl.fileContent, cloud, detectContentType(refFileID));
      const urlRes = await cloud.getTempFileURL({ fileList: [refFileID] });
      const u = urlRes.fileList[0] && urlRes.fileList[0].tempFileURL;
      if (!u) throw new Error('参考图地址获取失败');
      imageUrls.push(u);
    }

    // 4. prompt 服务端文本内容安全（msgSecCheck，违规抛标准化错误，异常 FAIL_OPEN）
    await assertTextSafe(promptText, cloud);

    // 5. 限流（通过内容安全后再计数，避免无效请求消耗额度；失败不退还，防恶意重试刷）
    const rl = await rateLimiter.checkRateLimit(openid, FEATURE_KEY, cloud);
    console.log('[aiTextToImage] checkRateLimit 结果', { openid, rl });
    if (!rl.ok) {
      return {
        success: false,
        error: 'rate_limit',
        limit: rl.limit,
        used: rl.used,
        resetAt: '次日0点'
      };
    }

    // 6. 比例 → Resolution（服务端单点映射，便于按官方尺寸列表更新）
    const resolution = RATIO_RESOLUTION[ratio] || DEFAULT_RESOLUTION;

    // 7. 提交任务（Revise:1 开启 prompt 改写，官方建议默认开，预计增加约 20s 生成耗时——异步轮询不影响 submit 返回速度）
    //    SDK 版本日志：生图任务接口曾随 SDK 版本迁移产品（aiart→hunyuan），
    //    再遇 "not a function" 先看这行确认部署的 SDK 版本。
    const sdkVersion = (() => { try { return require('tencentcloud-sdk-nodejs/package.json').version; } catch (e) { return 'unknown'; } })();
    console.log('[aiTextToImage] tencentcloud-sdk-nodejs 版本:', sdkVersion, '| 生图地域: ap-guangzhou(官方唯一支持)');
    const client = newClient(cred);
    const params = {
      Prompt: promptText,
      Resolution: resolution,
      Revise: 1,   // prompt 扩写开关（官方建议默认开）
      LogoAdd: 1   // 显式 AI 生成水印（深度合成合规义务，保持默认，不隐藏）
    };
    // 参考图：新接口为单个 ContentImage（取第一张，MAX_REFERENCES 已收窄为 1）
    if (imageUrls.length > 0) params.ContentImage = { ImageUrl: imageUrls[0] };

    const response = await client.SubmitHunyuanImageJob(params);
    const jobId = response && response.JobId;
    if (!jobId) {
      throw new Error('AI 未返回任务 ID');
    }

    // 任务落库（_id = JobId）：定时补完 + 完成通知的依据；失败不影响生成主流程
    try {
      await db.collection(COL_JOBS).doc(jobId).set({
        data: {
          openid: openid || '',
          prompt: promptText.slice(0, 12), // 推送 thing 字段 20 字上限，预留《》与前后缀
          ratio,
          status: 'running',
          subscribed: event.subscribePush === 1,
          createdAt: new Date(),
          updatedAt: new Date()
        }
      });
    } catch (e) {
      console.warn('[aiTextToImage] 任务落库失败（不影响生成）', e && (e.errMsg || e.message));
    }

    return {
      success: true,
      taskId: jobId,
      used: rl.used,
      limit: rl.limit,
      degraded: !!rl.degraded,
      rlReason: rl.reason || ''
    };
  } catch (err) {
    console.error('[aiTextToImage] 提交任务失败', err);
    const normalized = normalizeError(err);
    return { success: false, error: normalized.message, errorCode: normalized.code };
  }
}

// ============================================================
// query：轮询任务状态
// ============================================================
async function queryTask(event) {
  const { taskId } = event;
  if (!taskId) {
    return { success: false, status: 'fail', error: '缺少任务 ID' };
  }

  try {
    const cred = secret.getCredentials();
    // query 在 demo 态不应被调用（submit demo 已让前端停止轮询）；防御性兜底
    if (!cred.available) {
      return { success: false, status: 'fail', error: 'AI 绘图服务未配置' };
    }

    const client = newClient(cred);
    const resp = await client.QueryHunyuanImageJob({ JobId: taskId });
    const r = (resp && resp.Response) || resp || {};
    const code = String(r.JobStatusCode || ''); // '1'等待 '2'运行 '4'失败 '5'完成

    // 失败
    if (code === '4') {
      const f = normalizeJobFailure(r.JobErrorCode, r.JobErrorMsg);
      return { success: false, status: 'fail', error: f.message, errorCode: f.code };
    }

    // 完成：下载 ResultImage[0]（Url 数组，1h 过期）→ 存自己云存储 → 返 fileID
    if (code === '5') {
      // 与定时补完任务抢占（running→storing 原子转移）：谁先认领谁落盘，避免重复存图
      let claimed = true;
      try {
        const c = await db.collection(COL_JOBS).where({ _id: taskId, status: 'running' }).update({ data: { status: 'storing' } });
        if (c.stats && c.stats.updated === 0) {
          const cnt = await db.collection(COL_JOBS).where({ _id: taskId }).count();
          claimed = !(cnt && cnt.total > 0); // 有记录但非 running → 定时器已接管
        }
      } catch (e) { claimed = true; } // 落库异常时不阻塞原查询流程
      if (!claimed) {
        // 定时器正在/已经落盘：完成则直接复用其 fileID，否则下轮轮询再取
        const rec = await db.collection(COL_JOBS).doc(taskId).get().catch(() => null);
        const rd = rec && rec.data;
        if (rd && rd.fileID) {
          return { success: true, status: 'done', fileID: rd.fileID, revisedPrompt: rd.revisedPrompt || '' };
        }
        return { success: true, status: 'running' };
      }
      const imgs = Array.isArray(r.ResultImage) ? r.ResultImage : [];
      const resultUrl = imgs[0];
      if (!resultUrl) {
        return { success: false, status: 'fail', error: '生成成功但结果为空，请重试' };
      }
      const buffer = await fetchToBuffer(resultUrl);
      const upload = await cloud.uploadFile({
        cloudPath: `aiTextToImage/${Date.now()}.jpg`,
        fileContent: buffer
      });
      // RevisedPrompt 可能为空（关闭改写时返原 prompt），透传给前端展示（可选）
      const revised = Array.isArray(r.RevisedPrompt) && r.RevisedPrompt[0] ? r.RevisedPrompt[0] : '';
      // 同步任务记录（最佳努力；失败不影响返回）
      try {
        await db.collection(COL_JOBS).where({ _id: taskId, status: 'storing' }).update({
          data: { status: 'done', fileID: upload.fileID, finishedAt: new Date(), revisedPrompt: revised }
        });
      } catch (e) { /* 静默 */ }
      return { success: true, status: 'done', fileID: upload.fileID, revisedPrompt: revised };
    }

    // '1' 等待 / '2' 运行 / 其他 → 继续轮询
    return { success: true, status: 'running' };
  } catch (err) {
    console.error('[aiTextToImage] 查询任务失败', err);
    const normalized = normalizeError(err);
    return { success: false, status: 'fail', error: normalized.message, errorCode: normalized.code };
  }
}

// ============================================================
// enhancePrompt：VLM 辅助写专业生图 prompt（走免费 10 亿 token，不限流）
// ============================================================
async function enhancePrompt(event) {
  const { idea, referenceFileIDs } = event;
  const ideaText = String(idea || '').trim().slice(0, 500);

  try {
    // 参考图：最多取 1 张交给视觉模型「看」（多图也能看，但 1 张足够且省 token）
    let imageURL = '';
    const refs = Array.isArray(referenceFileIDs) ? referenceFileIDs.slice(0, 1) : [];
    if (refs.length > 0 && tokenhub.isConfigured()) {
      const refFileID = refs[0];
      const dl = await cloud.downloadFile({ fileID: refFileID });
      await contentCheck.assertImageSafe(dl.fileContent, cloud, detectContentType(refFileID));
      const urlRes = await cloud.getTempFileURL({ fileList: [refFileID] });
      imageURL = urlRes.fileList[0] && urlRes.fileList[0].tempFileURL;
    }

    // TokenHub API Key 未配置 → 返固定示例 prompt + demo:true（前端标注"示例"）
    if (!tokenhub.isConfigured()) {
      return { success: true, demo: true, prompt: SAMPLE_PROMPT };
    }

    // 构造消息：有参考图用 content 数组（多模态），无参考图用 content 字符串（纯文本）—— 不可混用
    const instruction = buildEnhanceInstruction(ideaText, !!imageURL);
    const messages = [];
    if (imageURL) {
      messages.push({
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: tokenhub.normalizeImageUrl(imageURL) } },
          { type: 'text', text: instruction }
        ]
      });
    } else {
      messages.push({ role: 'user', content: instruction });
    }

    const text = await tokenhub.chatCompletion({ messages });
    if (!text) {
      return { success: false, error: 'AI 未能生成提示词，请重试' };
    }

    // 清理：去 markdown 代码块围栏 / 首尾引号 / 多余空白
    const cleaned = cleanPromptText(text);
    return { success: true, demo: false, prompt: cleaned };
  } catch (err) {
    console.error('[aiTextToImage] 辅助写 prompt 失败', err);
    return { success: false, error: 'AI 构思提示词失败，请稍后重试' };
  }
}

// ============================================================
// 辅助函数
// ============================================================

/**
 * 构造混元生图客户端（TC3 签名）。
 * 地域钉死 ap-guangzhou：SubmitHunyuanImageJob / QueryHunyuanImageJob 官方仅支持广州地域
 * （docs 1729/105969、1729/110429），与全局 TENCENTCLOUD_REGION 解耦——
 * 旧 aiart 接口支持多地域，迁移后环境变量若配了其他 region 会报 UnsupportedRegion。
 */
function newClient(cred) {
  return new HunyuanClient({
    credential: { secretId: cred.secretId, secretKey: cred.secretKey },
    region: 'ap-guangzhou',
    profile: { signMethod: 'TC3-HMAC-SHA256' }
  });
}

/**
 * 构造 VLM「写 prompt」指令
 */
function buildEnhanceInstruction(idea, hasRef) {
  return [
    '你是一位专业的 AI 绘画提示词工程师。请根据下面的简短描述' +
      (hasRef ? '（并参考附图的主体与风格）' : '') +
      '，扩写为一段高质量的中文生图提示词，供腾讯混元文生图模型使用。',
    '',
    '要求：',
    '1. 涵盖主体、环境背景、艺术风格、构图、光影、色彩、画质等关键要素；',
    '2. 中文表达，150-300 字，语句流畅；',
    '3. 画面尽量不含文字（模型对文字渲染较弱）；',
    '4. 不得包含违规、敏感或真人相关信息；',
    '5. 只输出提示词正文本身，不要任何解释、前言、后记、引号或 markdown 代码块。',
    '',
    '简短描述：' + (idea || '（无具体描述，请自由发挥一个唯美、有氛围感的画面）')
  ].join('\n');
}

/**
 * 清理 VLM 返回：去 ``` 围栏、首尾引号、多余空白
 */
function cleanPromptText(text) {
  let t = String(text).trim();
  // 去 ``` / ```json 围栏
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  // 去首尾配对的中英引号
  if (/^["“]/.test(t) && /["”]$/.test(t)) {
    t = t.replace(/^["“]/, '').replace(/["”]$/, '');
  }
  return t.trim();
}

/**
 * 服务端文本内容安全（msgSecCheck）。违规抛标准化错误；服务异常 FAIL_OPEN 放行
 * （腾讯生图侧仍会以 OperationDenied.TextIllegalDetected 兜底拒违规）。
 */
async function assertTextSafe(text, cloud) {
  if (!text) return;
  let result;
  try {
    result = await cloud.openapi.security.msgSecCheck({ content: String(text).slice(0, 2500) });
  } catch (e) {
    const code = e && e.errCode;
    if (code === 86414 || (e && typeof e.errMsg === 'string' && /86414|risk/i.test(e.errMsg))) {
      throw new Error('提示词可能包含违规内容，请修改后重试');
    }
    console.error('[aiTextToImage] 文本检测异常，降级放行', e && (e.errCode || e.message));
    return;
  }
  if (result && result.errCode && result.errCode !== 0) {
    throw new Error('提示词可能包含违规内容，请修改后重试');
  }
  if (result && result.result && result.result.suggest === 'risky') {
    throw new Error('提示词可能包含违规内容，请修改后重试');
  }
}

/**
 * 把生图任务接口抛出的错误归一化为友好文案 + errorCode
 *  - 文本违规（TextIllegalDetected）→ 标准化违规提示
 *  - 图片违规（ImageIllegalDetected）→ 参考图违规提示
 *  - 审核不通过（GenerateImageFailed）→ 标准化提示
 *  - 并发超限（JobNumExceed）→ 排队中
 *  - 频率限制（RequestLimitExceeded）→ 稍后重试
 *  - 计费 / 未开通（InArrears/LowBalance/NotExist/StopUsing）→ 服务未开通
 *  - 文本过长（TextLengthExceed）→ 精简提示
 *  - 超时 → 超时重试
 *  - 其他 → 生成失败请重试
 */
function normalizeError(err) {
  const msg = String((err && err.message) || (err && err.errMsg) || '');
  const code = String((err && err.code) || '');
  const bucket = msg + ' ' + code;

  if (/TextIllegalDetected/i.test(bucket)) {
    return { message: '提示词可能包含违规内容，请修改后重试', code: 'TextIllegalDetected' };
  }
  if (/ImageIllegalDetected|86414/i.test(bucket)) {
    return { message: '参考图可能包含违规内容，请更换后重试', code: 'ImageIllegalDetected' };
  }
  if (/GenerateImageFailed/i.test(bucket)) {
    return { message: '生成失败，提示词或参考图可能未通过审核，请修改后重试', code: 'GenerateImageFailed' };
  }
  if (/JobNumExceed|并发|排队/i.test(bucket)) {
    return { message: '生成排队中，请稍候重试', code: 'JobNumExceed' };
  }
  if (/RequestLimitExceeded|频率|频繁/i.test(bucket)) {
    return { message: '请求过于频繁，请稍候重试', code: 'RequestLimitExceeded' };
  }
  if (/InArrears|LowBalance|NotExist|StopUsing|ChargeStatusException|欠费|未开通|停服/i.test(bucket)) {
    return { message: 'AI 绘图服务暂不可用，请稍后重试', code: 'ServiceUnavailable' };
  }
  if (/TextLengthExceed|过长/i.test(bucket)) {
    return { message: '提示词过长，请精简后重试', code: 'TextLengthExceed' };
  }
  if (/超时|timeout|timed out|RequestTimeout/i.test(bucket)) {
    return { message: 'AI 生成超时，请重试', code: 'Timeout' };
  }
  return { message: '生成失败，请重试', code: 'Unknown' };
}

/**
 * query 侧任务失败归一化（JobStatusCode='4'）。JobErrorMsg 常为笼统"处理失败"，
 * 按 JobErrorCode / 消息特征匹配违规；其余按通用失败处理。
 */
function normalizeJobFailure(jobErrorCode, jobErrorMsg) {
  const bucket = String(jobErrorCode || '') + ' ' + String(jobErrorMsg || '');
  if (/ImageIllegalDetected|TextIllegalDetected|违规|illegal|审核|86414/i.test(bucket)) {
    return { message: '生成失败，提示词或参考图可能未通过审核，请修改后重试', code: 'AuditFailed' };
  }
  if (/ServerError|InnerError|RpcFail|Unknown|内部/i.test(bucket)) {
    return { message: 'AI 服务暂时开小差了，请稍后重试', code: 'ServerError' };
  }
  return { message: '生成失败，请重试或更换提示词', code: 'JobFailed' };
}

/**
 * 从 fileID / 文件名推断 MIME（仅用于内容安全送检）
 */
function detectContentType(fileID) {
  const s = String(fileID || '').toLowerCase();
  if (s.endsWith('.png')) return 'image/png';
  if (s.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

/**
 * 下载公网 Url 到 Buffer（无额外依赖；支持重定向与超时）。
 * 用于把 1h 过期的 ResultImage Url 落到自己云存储。
 */
function fetchToBuffer(url, redirects) {
  if (redirects === undefined) redirects = 0;
  return new Promise((resolve, reject) => {
    if (redirects > 5) {
      reject(new Error('下载结果图失败：重定向次数过多'));
      return;
    }
    const lib = String(url).indexOf('https:') === 0 ? https : http;
    const req = lib.get(url, { timeout: 30000 }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        resolve(fetchToBuffer(next, redirects + 1));
        return;
      }
      if (status !== 200) {
        res.resume();
        reject(new Error('下载结果图失败：HTTP ' + status));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => {
      req.destroy(new Error('下载结果图超时'));
    });
    req.on('error', reject);
  });
}

// 密钥未配置时的示例 prompt（demo 态返回，前端标注"示例"）
const SAMPLE_PROMPT =
  '一只橘色的猫咪戴着赛博朋克风格的护目镜，蹲在霓虹灯闪烁的雨夜街头，' +
  '背景是模糊的高楼与全息广告牌，湿润的路面反射着青色与品红色的光，' +
  '电影级光影，高细节，8k 画质，氛围感十足。';

// ============================================================
// tick（定时触发器，每分钟）：扫描 running 任务 → 补完落盘 → 已订阅用户推送
// 与前端轮询共用原子认领（running→storing），谁先认领谁落盘，避免重复存图
// ============================================================
async function processJobs() {
  let jobs;
  try {
    jobs = await db.collection(COL_JOBS).where({ status: 'running' }).limit(20).get();
  } catch (e) {
    console.warn('[aiTextToImage] 读取任务失败（集合 ai_gen_jobs 可能未创建）', e && (e.errMsg || e.message));
    return { success: true, skipped: 'collection missing' };
  }
  let doneCount = 0;
  for (const doc of jobs.data) {
    // 超时失效：running 超过 2 小时（混元任务异常挂起）→ 标记失败，避免永久占用扫描位
    const created = doc.createdAt ? new Date(doc.createdAt).getTime() : 0;
    if (created && Date.now() - created > JOB_STALE_MS) {
      await db.collection(COL_JOBS).doc(doc._id).update({
        data: { status: 'fail', error: '任务超时失效' }
      }).catch(() => {});
      continue;
    }
    // 认领：running → storing（原子）；抢不到说明前端轮询正在处理，跳过
    const c = await db.collection(COL_JOBS).where({ _id: doc._id, status: 'running' }).update({ data: { status: 'storing' } }).catch(() => null);
    if (!c || !c.stats || c.stats.updated === 0) continue;
    try {
      const client = newClient(secret.getCredentials());
      const resp = await client.QueryHunyuanImageJob({ JobId: doc._id });
      const r = (resp && resp.Response) || resp || {};
      const code = String(r.JobStatusCode || '');
      if (code === '5') {
        const imgs = Array.isArray(r.ResultImage) ? r.ResultImage : [];
        if (!imgs[0]) throw new Error('结果为空');
        const buffer = await fetchToBuffer(imgs[0]);
        const upload = await cloud.uploadFile({
          cloudPath: `aiTextToImage/done_${Date.now()}.jpg`,
          fileContent: buffer
        });
        const revised = Array.isArray(r.RevisedPrompt) && r.RevisedPrompt[0] ? r.RevisedPrompt[0] : '';
        await db.collection(COL_JOBS).doc(doc._id).update({
          data: { status: 'done', fileID: upload.fileID, finishedAt: new Date(), revisedPrompt: revised }
        });
        doneCount++;
        await notifyDone(doc, revised || doc.prompt);
      } else if (code === '4') {
        await db.collection(COL_JOBS).doc(doc._id).update({
          data: { status: 'fail', error: r.JobErrorMsg || '生成失败', errorCode: r.JobErrorCode || '' }
        }).catch(() => {});
      } else {
        // 仍在排队/生成 → 释放回 running，下一轮再查
        await db.collection(COL_JOBS).doc(doc._id).update({ data: { status: 'running' } }).catch(() => {});
      }
    } catch (err) {
      console.warn('[aiTextToImage] 补完查询失败，释放回 running', doc._id, err && err.message);
      await db.collection(COL_JOBS).doc(doc._id).update({ data: { status: 'running' } }).catch(() => {});
    }
  }
  return { success: true, doneCount, scanned: jobs.data.length };
}

/**
 * 生成完成推送（一次性订阅消息；AI_GEN_TEMPLATE_ID 未配置或用户未授权时静默跳过）。
 * ✅ 字段编号已对齐实际模板（2026-11-28 详情页）：作品名称=thing1 / 完成时间=date2 / 温馨提示=thing3。
 * date2 为日期类型，值格式要求"yyyy年M月d日"；若发送报格式错误，去掉时分部分即可。
 */
async function notifyDone(doc, workName) {
  if (!doc.subscribed || !AI_GEN_TEMPLATE_ID || !doc.openid) return;
  try {
    const t = new Date(Date.now() + 8 * 3600 * 1000); // 北京时间
    const finishTime = `${t.getFullYear()}年${t.getMonth() + 1}月${t.getDate()}日 ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    await cloud.openapi.subscribeMessage.send({
      touser: doc.openid,
      templateId: AI_GEN_TEMPLATE_ID,
      page: `pkgAi/pages/aiTextToImage/aiTextToImage?taskId=${doc._id}`,
      data: {
        thing1: { value: `AI画作《${doc.prompt}》` },
        date2: { value: finishTime },
        thing3: { value: '已完成，点击查看并保存' }
      }
    });
    console.log('[aiTextToImage] 完成通知已推送', doc._id);
  } catch (e) {
    // 43101 = 用户未订阅/授权次数已消耗；其余打印便于排查
    console.warn('[aiTextToImage] 完成通知推送失败', e && (e.errMsg || e.errCode));
  }
}
