// cloudfunctions/greetingReminder/index.js
// 今日问候 · 节日提醒云函数 —— 订阅记录 + 定时推送（订阅消息）
//
// 两个入口：
//   action:'subscribe'（前端 requestSubscribeMessage 授权后调用）:
//     记录 { openid, templateId } 到 greeting_reminder_subs 集合（集合需控制台手动创建）
//   定时触发（config.json triggers，每天 07:00 北京时间）:
//     检查未来 36 小时内的节日/节气 → 向所有订阅者推送一条订阅消息
//
// 配置项（云开发控制台 → 云函数 → 环境变量）：
//   REMINDER_TEMPLATE_ID  订阅消息模板 ID（公众平台「订阅消息」申请通过后填入）；
//     未配置时定时推送静默跳过（不影响 subscribe 记录）。
//   推送的 data 字段名（thing1/date1/thing2…）必须与所申请模板的字段一一对应，
//     申请模板后按实际字段名调整 pushTargets() 里的 data 结构。
//
// 日期引擎：vendor 同款 solarlunar（天文节气 + 农历换算，覆盖 1900-2100），与前端
// pkgGreeting/data/templates.js 口径一致；此处仅保留"明天/今天是否节日节气"所需子集。
//
// 一次性订阅说明：订阅消息为"授权一次、推送一条"。用户每次授权可收到一条提醒；
// 长期订阅模板仅公共服务类目开放，问候工具按一次性订阅设计。

const cloud = require('wx-server-sdk');
const vendor = require('./solarlunar.js');
const lunarLib = vendor.default || vendor;

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const COL = 'greeting_reminder_subs';
const TEMPLATE_ID = (process.env.REMINDER_TEMPLATE_ID || '').trim();

const TERM_NAMES = [
  '小寒', '大寒', '立春', '雨水', '惊蛰', '春分',
  '清明', '谷雨', '立夏', '小满', '芒种', '夏至',
  '小暑', '大暑', '立秋', '处暑', '白露', '秋分',
  '寒露', '霜降', '立冬', '小雪', '大雪', '冬至'
];

const GREGORIAN_FESTIVALS = {
  '01-01': '元旦',
  '03-08': '妇女节',
  '05-01': '劳动节',
  '06-01': '儿童节',
  '09-10': '教师节',
  '10-01': '国庆节',
  '12-25': '圣诞节'
};

const LUNAR_FESTIVALS = {
  '1-1': '春节',
  '1-15': '元宵节',
  '5-5': '端午节',
  '8-15': '中秋节',
  '9-9': '重阳节'
};

/** 当天节日/节气名（与前端口径一致：节日优先，闰月不过节），无则空串 */
function occasionName(date) {
  const y = date.getFullYear();
  const m = date.getMonth() + 1;
  const d = date.getDate();
  const mdKey = `${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (GREGORIAN_FESTIVALS[mdKey]) return GREGORIAN_FESTIVALS[mdKey];

  if (m === 5 && d === nthWeekday(y, 5, 0, 2)) return '母亲节';
  if (m === 6 && d === nthWeekday(y, 6, 0, 3)) return '父亲节';

  const lunar = lunarLib.solar2lunar(y, m, d);
  if (lunar && !lunar.isLeap) {
    const next = new Date(y, m - 1, d + 1);
    const nl = lunarLib.solar2lunar(next.getFullYear(), next.getMonth() + 1, next.getDate());
    if (nl && nl.lMonth === 1 && nl.lDay === 1 && !nl.isLeap) return '除夕';
    const lunarKey = `${lunar.lMonth}-${lunar.lDay}`;
    if (LUNAR_FESTIVALS[lunarKey]) return LUNAR_FESTIVALS[lunarKey];
  }

  const n1 = (m - 1) * 2 + 1;
  if (lunarLib.getTerm(y, n1) === d) return TERM_NAMES[n1 - 1];
  if (lunarLib.getTerm(y, n1 + 1) === d) return TERM_NAMES[n1];
  return '';
}

function nthWeekday(year, month, weekday, n) {
  const first = new Date(year, month - 1, 1);
  const offset = (weekday - first.getDay() + 7) % 7;
  return 1 + offset + (n - 1) * 7;
}

/** 未来 withinDays 天内的节日/节气（含今天）， [{name, monthDay, daysUntil}] */
function upcomingWithin(days) {
  const now = new Date(Date.now() + 8 * 3600 * 1000); // 云函数 UTC → 北京时间
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const result = [];
  for (let i = 0; i <= days; i++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i);
    const name = occasionName(d);
    if (name) {
      result.push({
        name,
        monthDay: `${d.getMonth() + 1}月${d.getDate()}日`,
        daysUntil: i
      });
    }
  }
  return result;
}

exports.main = async (event) => {
  const action = (event && event.action) || 'tick';
  const wxCtx = cloud.getWXContext();
  const openid = wxCtx && wxCtx.OPENID;

  // 订阅记录：前端授权后调用（一次性订阅，授权一次可推送一条）
  if (action === 'subscribe') {
    if (!openid) return { success: false, error: 'no openid' };
    const templateId = event.templateId || TEMPLATE_ID;
    if (!templateId) return { success: false, error: '缺少 templateId' };
    try {
      await db.collection(COL).doc(`${openid}_${templateId}`).set({
        data: { openid, templateId, updatedAt: new Date() }
      });
      return { success: true };
    } catch (e) {
      console.error('[greetingReminder] 记录订阅失败', e);
      return { success: false, error: e.message || '记录失败' };
    }
  }

  // 定时推送（每天 07:00 由 config.json 触发器拉起）
  if (!TEMPLATE_ID) {
    console.log('[greetingReminder] REMINDER_TEMPLATE_ID 未配置，跳过推送');
    return { success: true, skipped: 'no template' };
  }
  const targets = upcomingWithin(1); // 今天 + 明天
  if (!targets.length) {
    console.log('[greetingReminder] 近 36 小时无节日/节气');
    return { success: true, none: true };
  }
  const head = targets[0];
  const subs = await db.collection(COL).limit(1000).get().catch(() => ({ data: [] }));
  let sent = 0;
  let failed = 0;
  for (const s of subs.data) {
    if (!s.openid) continue;
    try {
      // ⚠️ data 字段名须与所申请订阅消息模板的字段一一对应，申请后按实际调整
      await cloud.openapi.subscribeMessage.send({
        touser: s.openid,
        templateId: TEMPLATE_ID,
        page: 'pkgGreeting/pages/greeting/greeting',
        data: {
          thing1: { value: `${head.name}快到了` },
          date1: { value: head.monthDay },
          thing2: { value: '打开图个简单，给家人做张问候图吧' }
        }
      });
      sent++;
    } catch (e) {
      failed++;
      // 43101 = 用户未订阅/授权已消耗；其余打印便于排查
      console.warn('[greetingReminder] 推送失败', s.openid, e && (e.errMsg || e.message));
    }
  }
  console.log(`[greetingReminder] 推送完成 成功${sent} 失败${failed}`);
  return { success: true, sent, failed, targets };
};
