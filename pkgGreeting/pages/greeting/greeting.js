// pkgGreeting/pages/greeting/greeting.js
// 今日问候：选照片 → 挑样式配祝福 → 生成问候图 → 发亲友/存相册
//
// 定位约定：本页是工具箱上的一个"表达场景"。自带浅色大字皮肤（见 greeting.wxss
// 的 page 级覆盖），不影响全局赛博朋克主题；成品图右下角低调尾签即传播出口，
// 无任何"分享解锁"机制。
//
// 云函数约定（cloudfunctions/aiCaption）：mode='greeting' + greetingCtx，
// featureKey 仍为 'caption'（每日独立限额）；mock=true 表示密钥未配置的示例
// 文案，前端标注「示例」。本地祝福池兜底，无 AI 时功能完整。
//
// 分享落地归因：分享卡 path 带 src=share&tpl=<id>，本页 onLoad 解析上报
// greeting_landing；配合 utils/analytics 的启动 scene 码可看群聊来源占比。

const analytics = require('../../../utils/analytics');
const { guardImage, guardText } = require('../../../utils/content-check');
const { buildGIF } = require('../../utils/gif-encoder');
const {
  TEMPLATES, SLOTS, getOccasion, formatDate, slotIdByHour, getBlessingPool, getUpcomingOccasions, getLunarDateText
} = require('../../data/templates');

// 节日提醒订阅消息模板 ID：公众平台「订阅消息」申请通过后填入（配套 greetingReminder 云函数）
const REMINDER_TPL_ID = '';

// 标题字体栈：楷体优先（iOS/部分安卓自带），无楷体设备自动回退粗黑体
const TITLE_FONT = '"Kaiti SC", "STKaiti", "KaiTi", "FZKaiTi", serif';

const MAX_PHOTOS = 4;
const TAIL_SIGN = '图个简单 · 今日问候';
const MAX_TEXT_LEN = 32;

// 动图（GIF）参数：帧分辨率 = 设计坐标的 2/3（竖版 720×960 / 横版 960×720，见 _layoutFor），
// 100ms/帧无限循环
const ANIM_DELAY_CS = 10;
const BREATH_FRAMES = 12;   // 文字呼吸：一个正弦周期
const TYPEIN_FRAMES = 16;   // 逐字浮现：10 帧打字 + 6 帧停留
const TYPEIN_RAMP = 0.6;    // 时间线前 60% 完成打字，其后整句停留

Page({
  data: {
    step: 1,               // 1 选照片 / 2 样式祝福 / 3 成品
    photos: [],            // [{src}]
    templates: TEMPLATES,
    tplId: TEMPLATES[0].id,
    animKinds: [
      { id: 'none', label: '不动' },
      { id: 'breath', label: '文字呼吸' },
      { id: 'typein', label: '逐字浮现' }
    ],
    animKind: 'none',      // none=静图JPG / breath / typein=GIF
    outIsGif: false,       // 成品是否动图（决定发送/保存分支）
    fitKinds: [
      { id: 'cover', label: '裁剪铺满' },
      { id: 'contain', label: '完整不裁脸' }
    ],
    fitMode: 'cover',      // 照片适配：cover 裁切铺满 / contain 完整显示
    orientKinds: [
      { id: 'auto', label: '自动' },
      { id: 'portrait', label: '竖版' },
      { id: 'landscape', label: '横版' }
    ],
    orientMode: 'auto',    // 画幅：auto 按首图宽高比 / portrait / landscape
    lunarText: '',         // 农历日期文案 "农历十月二十 · 丙午马年"
    exportProgress: '',    // 动图帧级进度（步骤2按钮文案复用）
    reminderOn: false,     // 节日提醒是否已开启（本地标记）
    slots: SLOTS,
    slotId: 'morning',
    pool: [],              // 当前时段祝福池
    poolIdx: 0,            // 池中选中项（-1 = 自定义/AI 文案）
    blessingText: '',
    aiLoading: false,
    aiCaptions: [],        // AI 候选
    aiMock: false,
    occasion: '',          // 今日节日/节气名，空 = 无
    occasionType: '',      // 'festival' | 'term'，顶部氛围带配色用
    slotLabel: '',         // 时段问候词（早安/日安/晚安），页头大字用
    dailyBlessing: '',     // 今日祝福（日期轮换句），页头/祝福卡共用
    upcoming: [],          // 近期节日/节气（天文数据推算，含倒计天数）
    showShareHint: false,  // 分享落地欢迎条
    dateText: '',          // "10月23日"
    outSrc: '',            // 成品临时文件
    coverSrc: '',          // 分享卡片专属 5:4 封面
    exporting: false,
    saving: false
  },

  onLoad(options) {
    const now = new Date();
    const occ = getOccasion(now);
    const slotId = slotIdByHour(now.getHours());

    analytics.track('tool_view', { toolId: 'greeting' });
    // 分享卡落地：src=share 时上报归因（tpl 参数直选模板）
    const fromShare = options && options.src === 'share';
    const tplOk = options && TEMPLATES.some(t => t.id === options.tpl);
    // 沿用上次样式：分享参数 > 上次成功生成的模板 > 首个模板
    let restored = null;
    try { restored = wx.getStorageSync('greeting_last_recipe') || null; } catch (e) { restored = null; }
    let tplId = tplOk ? options.tpl : TEMPLATES[0].id;
    if (!tplOk && restored && TEMPLATES.some(x => x.id === restored.tplId)) tplId = restored.tplId;
    if (fromShare) {
      analytics.track('greeting_landing', { tpl: tplId });
    }

    // 组合祝福池（节日/节气日场合池前置）+ 每日轮换：按日期取种子，
    // 默认句每天不同、当天内稳定（避免"天天第一句"的重复感）
    const pool = getBlessingPool(slotId, occ);
    const seed = now.getFullYear() * 400 + (now.getMonth() + 1) * 40 + now.getDate();
    this._dailyIdx = seed % pool.length;
    this._textEdited = false;
    let showShareHint = false;
    if (fromShare) {
      try {
        showShareHint = !wx.getStorageSync('greeting_share_hint_closed');
      } catch (e) { showShareHint = true; }
    }
    const restoredFit = restored && restored.fitMode === 'contain' ? 'contain' : 'cover';
    const restoredAnim = restored && (restored.animKind === 'breath' || restored.animKind === 'typein') ? restored.animKind : 'none';
    const restoredOrient = restored && ['auto', 'portrait', 'landscape'].indexOf(restored.orientMode) > -1 ? restored.orientMode : 'auto';
    this.setData({
      slotId,
      slotLabel: (SLOTS.find(x => x.id === slotId) || {}).label || '',
      tplId,
      animKind: restoredAnim,
      fitMode: restoredFit,
      orientMode: restoredOrient,
      lunarText: getLunarDateText(now),
      occasion: occ ? occ.name : '',
      occasionType: occ ? occ.type : '',
      dateText: formatDate(now),
      pool,
      poolIdx: this._dailyIdx,
      blessingText: pool[this._dailyIdx],
      dailyBlessing: pool[this._dailyIdx],
      upcoming: getUpcomingOccasions(now, 3),
      showShareHint,
      reminderOn: (function () { try { return !!wx.getStorageSync('greeting_reminder_on'); } catch (e) { return false; } })()
    });
  },

  // ---------- 第 1 步：选照片 ----------

  onChoose() {
    const that = this;
    const remain = MAX_PHOTOS - this.data.photos.length;
    if (remain <= 0) {
      wx.showToast({ title: `最多选 ${MAX_PHOTOS} 张`, icon: 'none' });
      return;
    }
    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success(res) {
        // 带上宽高：画幅自动判断用
        that._addPhotos(res.tempFiles.map(f => ({ src: f.tempFilePath, width: f.width, height: f.height })));
      }
    });
  },

  async _addPhotos(files) {
    // 内容安全：逐张过检，违规图直接丢弃（guardImage 已弹标准化提示）
    const ok = [];
    for (const f of files) {
      if (await guardImage(f.src)) ok.push({ src: f.src, width: f.width, height: f.height });
    }
    if (!ok.length) return;
    const photos = this.data.photos.concat(ok).slice(0, MAX_PHOTOS);
    this.setData({ photos });
  },

  onRemovePhoto(e) {
    const idx = e.currentTarget.dataset.index;
    const photos = this.data.photos.slice();
    photos.splice(idx, 1);
    this.setData({ photos });
  },

  goStep2() {
    if (!this.data.photos.length) {
      wx.showToast({ title: '先选一张照片吧', icon: 'none' });
      return;
    }
    analytics.track('greeting_step', { step: 2 });
    this.setData({ step: 2 });
  },

  // ---------- 第 2 步：样式与祝福语 ----------

  selectTpl(e) {
    this.setData({ tplId: e.currentTarget.dataset.id });
  },

  selectAnim(e) {
    this.setData({ animKind: e.currentTarget.dataset.id });
  },

  selectFit(e) {
    this.setData({ fitMode: e.currentTarget.dataset.id });
  },

  selectOrient(e) {
    this.setData({ orientMode: e.currentTarget.dataset.id });
  },

  /** 快速模式：跳过步骤 2，按当前默认（自动沿用上次）样式直接生成 */
  quickGenerate() {
    if (!this.data.photos.length) {
      wx.showToast({ title: '先选一张照片吧', icon: 'none' });
      return;
    }
    this.goPreview();
  },

  /** 开启节日提醒：订阅消息授权 → 云端记录（greetingReminder 定时触发器负责推送） */
  async enableReminder() {
    if (!REMINDER_TPL_ID) {
      wx.showModal({
        title: '节日提醒',
        content: '提醒服务配置中，敬请期待',
        showCancel: false
      });
      return;
    }
    try {
      const res = await wx.requestSubscribeMessage({ tmplIds: [REMINDER_TPL_ID] });
      if (res && res[REMINDER_TPL_ID] === 'accept') {
        try { wx.setStorageSync('greeting_reminder_on', 1); } catch (e) { /* 静默 */ }
        this.setData({ reminderOn: true });
        wx.cloud.callFunction({
          name: 'greetingReminder',
          data: { action: 'subscribe', templateId: REMINDER_TPL_ID }
        }).catch(() => { /* 记录失败不影响授权结果 */ });
        wx.showToast({ title: '已开启，节日前会提醒你', icon: 'none', duration: 2200 });
      }
    } catch (e) {
      console.warn('[greeting] 订阅消息授权失败', e && (e.errMsg || e.message));
    }
  },

  /** 今日祝福卡「用这句」：一键把每日轮换句选进祝福语 */
  useDailyBlessing() {
    this._textEdited = true;
    const idx = this.data.pool.indexOf(this.data.dailyBlessing);
    this.setData({ blessingText: this.data.dailyBlessing, poolIdx: idx });
    wx.showToast({ title: '已选好祝福，先选照片吧', icon: 'none' });
  },

  closeShareHint() {
    this.setData({ showShareHint: false });
    try { wx.setStorageSync('greeting_share_hint_closed', 1); } catch (e) { /* 存储异常静默 */ }
  },

  selectSlot(e) {
    const slotId = e.currentTarget.dataset.id;
    if (slotId === this.data.slotId) return;
    const occ = this.data.occasion
      ? { name: this.data.occasion, type: this.data.occasionType }
      : null;
    const pool = getBlessingPool(slotId, occ);
    // 文案未被用户改过时跟随时段切换（落到每日轮换位）；改过则尊重用户文案
    const follow = !this._textEdited;
    const idx = this._dailyIdx % pool.length;
    this.setData({
      slotId,
      pool,
      poolIdx: follow ? idx : this.data.poolIdx,
      blessingText: follow ? pool[idx] : this.data.blessingText
    });
  },

  pickBlessing(e) {
    const idx = e.currentTarget.dataset.index;
    this._textEdited = true;
    this.setData({ poolIdx: idx, blessingText: this.data.pool[idx] });
  },

  /** 随机换一句（排除当前选中的那条） */
  shuffleBlessing() {
    const pool = this.data.pool;
    if (pool.length < 2) return;
    let idx = Math.floor(Math.random() * pool.length);
    if (idx === this.data.poolIdx) idx = (idx + 1) % pool.length;
    this._textEdited = true;
    this.setData({ poolIdx: idx, blessingText: pool[idx] });
  },

  onTextChange(e) {
    this._textEdited = true;
    this.setData({ blessingText: e.detail.value, poolIdx: -1 });
  },

  /**
   * AI 写祝福：上传第一张照片作为画面参考，复用 aiCaption 云函数。
   * 限额用完/服务异常 → 提示回退本地祝福池，不阻断主流程。
   */
  async aiWrite() {
    if (this.data.aiLoading) return;
    const first = this.data.photos[0];
    if (!first) {
      wx.showToast({ title: '先选一张照片吧', icon: 'none' });
      return;
    }
    this.setData({ aiLoading: true });
    wx.showLoading({ title: 'AI 想句子里...', mask: true });
    try {
      const up = await new Promise((resolve, reject) => {
        wx.cloud.uploadFile({
          cloudPath: `aiGreeting/${Date.now()}_${Math.floor(Math.random() * 1000)}.jpg`,
          filePath: first.src,
          success: resolve,
          fail: reject
        });
      });
      const slotLabel = (SLOTS.find(s => s.id === this.data.slotId) || {}).label || '';
      const res = await wx.cloud.callFunction({
        name: 'aiCaption',
        data: {
          mode: 'greeting',
          fileID: up.fileID,
          greetingCtx: {
            slot: slotLabel,
            occasion: this.data.occasion,
            date: this.data.dateText
          }
        }
      });
      const r = (res && res.result) || {};
      if (!r.success || !r.captions || !r.captions.length) {
        throw new Error(r.error === 'rate_limit' ? 'limit' : 'service');
      }
      wx.hideLoading();
      analytics.track('greeting_ai', { ok: 1, mock: r.mock ? 1 : 0 });
      this.setData({
        aiCaptions: r.captions.slice(0, 3),
        aiMock: !!r.mock,
        aiLoading: false
      });
    } catch (e) {
      wx.hideLoading();
      analytics.track('greeting_ai', { ok: 0 });
      this.setData({ aiLoading: false });
      const isLimit = e && e.message === 'limit';
      wx.showToast({
        title: isLimit ? '今日 AI 次数用完，先用下面的祝福语吧' : 'AI 暂时没写出来，先用下面的祝福语吧',
        icon: 'none',
        duration: 2500
      });
    }
  },

  aiPick(e) {
    const idx = e.currentTarget.dataset.index;
    const text = this.data.aiCaptions[idx];
    if (!text) return;
    this._textEdited = true;
    this.setData({ blessingText: text, poolIdx: -1 });
  },

  // ---------- 生成与导出 ----------

  async goPreview() {
    const text = (this.data.blessingText || '').trim();
    if (!text) {
      wx.showToast({ title: '先写一句祝福吧', icon: 'none' });
      return;
    }
    // 文案内容安全（AI 生成或手输统一过检，不暴露原因）
    if (!(await guardText(text))) return;

    if (this.data.exporting) return;
    const isAnim = this.data.animKind !== 'none';
    this.setData({ exporting: true, exportProgress: '' });
    if (!isAnim) wx.showLoading({ title: '生成问候图中...', mask: true });
    try {
      const outSrc = isAnim ? await this._renderAnim() : await this._render();
      this._setProgress('生成分享封面…');
      const coverSrc = await this._renderCover();
      if (!isAnim) wx.hideLoading();
      analytics.track('greeting_render', {
        photos: this.data.photos.length,
        tpl: this.data.tplId,
        slot: this.data.slotId,
        anim: this.data.animKind
      });
      analytics.track('greeting_step', { step: 3 });
      // 记住本次配方：下次进入自动沿用（模板/动效/照片适配/画幅）
      try {
        wx.setStorageSync('greeting_last_recipe', {
          tplId: this.data.tplId,
          animKind: this.data.animKind,
          fitMode: this.data.fitMode,
          orientMode: this.data.orientMode
        });
      } catch (e) { /* 静默 */ }
      this.setData({ outSrc, coverSrc, outIsGif: isAnim, exporting: false, exportProgress: '', step: 3 });
    } catch (e) {
      if (!isAnim) wx.hideLoading();
      this.setData({ exporting: false, exportProgress: '' });
      console.error('[greeting] 渲染失败', e);
      wx.showToast({ title: '生成失败，再试一次', icon: 'none' });
    }
  },

  /** 动图帧级进度（静图走 showLoading，无此提示） */
  _setProgress(text) {
    if (this.data.animKind !== 'none') this.setData({ exportProgress: text });
  },

  /** 获取画布节点；每次调用按需重设内部分辨率（静图 1080×1440 / 动图帧 720×960） */
  _ensureCanvas(w, h) {
    if (this._canvas) {
      this._canvas.width = w;
      this._canvas.height = h;
      return Promise.resolve(this._canvas);
    }
    return new Promise((resolve, reject) => {
      wx.createSelectorQuery().in(this)
        .select('#greetingCanvas')
        .fields({ node: true })
        .exec(res => {
          const node = res && res[0] && res[0].node;
          if (!node) {
            reject(new Error('canvas node not found'));
            return;
          }
          node.width = w;
          node.height = h;
          this._canvas = node;
          resolve(node);
        });
    });
  },

  _loadImage(canvas, src) {
    return new Promise((resolve, reject) => {
      const img = canvas.createImage();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('image load fail: ' + src));
      img.src = src;
    });
  },

  /** 画幅解析：auto 按首图宽高比（横图→横版），否则用户指定 */
  _resolveOrient() {
    if (this.data.orientMode === 'portrait') return 'portrait';
    if (this.data.orientMode === 'landscape') return 'landscape';
    const p0 = this.data.photos[0];
    if (p0 && p0.width && p0.height && p0.width > p0.height) return 'landscape';
    return 'portrait';
  },

  /**
   * 画幅版式：竖版 1080×1440（3:4）/ 横版 1440×1080（4:3）。
   * 纵向节奏：标题 → 日期 → 照片卡（加高吃掉留白）→ 祝福 → 尾签，首尾留白对称。
   */
  _layoutFor(orient) {
    if (orient === 'landscape') {
      return {
        orient, W: 1440, H: 1080,
        titleY: 150, titleFont: 96,
        dateY: 212, dateFont: 36,
        frame: { x: 90, y: 248, w: 1260, h: 552, r: 36 },
        blessY: 872, blessFont: 52, blessLH: 74,
        tailY: 986, tailFont: 26
      };
    }
    return {
      orient, W: 1080, H: 1440,
      titleY: 184, titleFont: 110,
      dateY: 272, dateFont: 40,
      frame: { x: 90, y: 322, w: 900, h: 756, r: 36 },
      blessY: 1186, blessFont: 52, blessLH: 78,
      tailY: 1342, tailFont: 26
    };
  },

  /** 静图：按画幅单帧出 JPG（t=1 全显、无动效） */
  async _render() {
    const L = this._layoutFor(this._resolveOrient());
    const canvas = await this._ensureCanvas(L.W, L.H);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const imgs = await this._loadPhotos(canvas);
    this._drawGreeting(ctx, 1, imgs, 'none', L);
    return new Promise((resolve, reject) => {
      wx.canvasToTempFilePath({
        canvas,
        fileType: 'jpg',
        quality: 0.92,
        success: res => resolve(res.tempFilePath),
        fail: reject
      });
    });
  },

  /** 动图：帧画布 = 设计坐标 2/3（竖版 720×960 / 横版 960×720）→ 帧循环 → buildGIF → 写用户目录 */
  async _renderAnim() {
    const L = this._layoutFor(this._resolveOrient());
    const FW = Math.round(L.W * 2 / 3);
    const FH = Math.round(L.H * 2 / 3);
    const canvas = await this._ensureCanvas(FW, FH);
    const ctx = canvas.getContext('2d');
    if (typeof ctx.getImageData !== 'function') {
      throw new Error('当前微信版本不支持像素读取，请升级微信');
    }
    const s = FW / L.W;
    ctx.setTransform(s, 0, 0, s, 0, 0);
    const imgs = await this._loadPhotos(canvas);

    const kind = this.data.animKind;
    const frameCount = kind === 'typein' ? TYPEIN_FRAMES : BREATH_FRAMES;
    const frames = [];
    for (let i = 0; i < frameCount; i++) {
      this._setProgress(`正在绘制 ${i + 1}/${frameCount} 帧…`);
      this._drawGreeting(ctx, i / frameCount, imgs, kind, L);
      const imgData = ctx.getImageData(0, 0, FW, FH);
      frames.push({ width: FW, height: FH, rgba: imgData.data, delayCs: ANIM_DELAY_CS });
      // 让出主线程，避免低端机长时间阻塞 UI
      await new Promise(r => setTimeout(r, 0));
    }

    this._setProgress('正在编码动图…');
    // dither 开启（真机验证后用户拍板：照片渐变色带改善优先于体积）
    const gifBytes = buildGIF(frames, { width: FW, height: FH, loop: 0, dither: true });
    const filePath = `${wx.env.USER_DATA_PATH}/greeting_${Date.now()}.gif`;
    await new Promise((resolve, reject) => {
      wx.getFileSystemManager().writeFile({
        filePath,
        data: gifBytes.buffer,
        encoding: 'binary',
        success: resolve,
        fail: reject
      });
    });
    return filePath;
  },

  /** 加载照片并采样均色（8×8 降采样），供"完整不裁脸"适配做底色 */
  async _loadPhotos(canvas) {
    const ctx = canvas.getContext('2d');
    const imgs = await Promise.all(this.data.photos.map(p => this._loadImage(canvas, p.src)));
    this._photoAvg = imgs.map((img, idx) => {
      try {
        ctx.drawImage(img, 0, 0, img.width || 1, img.height || 1, 0, 0, 8, 8);
        const d = ctx.getImageData(0, 0, 8, 8).data;
        let r = 0, g = 0, b = 0;
        for (let i = 0; i < 64; i++) { r += d[i * 4]; g += d[i * 4 + 1]; b += d[i * 4 + 2]; }
        return `rgb(${Math.round(r / 64)},${Math.round(g / 64)},${Math.round(b / 64)})`;
      } catch (e) {
        return ['#C8B89A', '#B9A488', '#D8C7A8'][idx % 3]; // 采样失败的暖色兜底
      }
    });
    return imgs;
  },

  /**
   * 分享卡片专属 5:4 封面（1080×864）：小标题 + 照片卡 + 祝福语放大置底。
   * 微信卡片按 5:4 居中裁切，3:4 成品图会被裁掉标题和祝福语，故单独出一张
   * 裁切安全构图；静图/动图统一用此封面（动图不再走默认截图混入界面文字）。
   */
  async _renderCover() {
    const W = 1080;
    const H = 864; // 5:4
    const canvas = await this._ensureCanvas(W, H);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const tpl = TEMPLATES.find(x => x.id === this.data.tplId) || TEMPLATES[0];
    const headWord = this.data.occasion || this.data.slotLabel;

    // 背景 + 柔光
    const grad = ctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, tpl.bg[0]);
    grad.addColorStop(0.55, tpl.bg[1]);
    grad.addColorStop(1, tpl.bg[2]);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = 0.15;
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    ctx.arc(-80, -60, 220, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(W + 40, H * 0.5, 180, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;

    // 标题 + 日期
    ctx.textAlign = 'center';
    ctx.fillStyle = tpl.text;
    ctx.font = 'bold 72px sans-serif';
    ctx.fillText(headWord, W / 2, 108);
    ctx.fillStyle = tpl.sub;
    ctx.font = '32px sans-serif';
    ctx.fillText(`${this.data.dateText} · ${this.data.lunarText}`, W / 2, 166);

    // 照片卡
    const frame = { x: 90, y: 210, w: 900, h: 400, r: 32 };
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.10)';
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 8;
    this._pathRound(ctx, frame.x, frame.y, frame.w, frame.h, frame.r);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.restore();
    const inner = { x: frame.x + 24, y: frame.y + 24, w: frame.w - 48, h: frame.h - 48 };
    const cells = this._photoCells(this.data.photos.length, inner);
    const imgs = await this._loadPhotos(canvas);
    const avg = this._photoAvg || [];
    for (let i = 0; i < cells.length && i < imgs.length; i++) {
      this._drawCover(ctx, imgs[i], cells[i], 1, this.data.fitMode, avg[i]);
    }

    // 祝福语放大置底
    const lines = this._wrapText(ctx, this.data.blessingText.trim(), inner.w, 46).slice(0, 2);
    ctx.fillStyle = tpl.text;
    ctx.font = 'bold 46px sans-serif';
    lines.forEach((line, i) => {
      ctx.fillText(line, W / 2, 690 + i * 62);
    });

    return new Promise((resolve, reject) => {
      wx.canvasToTempFilePath({
        canvas,
        fileType: 'jpg',
        quality: 0.9,
        success: res => resolve(res.tempFilePath),
        fail: reject
      });
    });
  },

  /**
   * 全量绘制（设计坐标系由版式 L 定义，调用方负责 ctx 缩放）。
   * @param {number} t 时间参数 ∈[0,1]，驱动文字动效；animKind='none' 时全显静帧
   */
  _drawGreeting(ctx, t, imgs, animKind, L) {
    const tpl = TEMPLATES.find(x => x.id === this.data.tplId) || TEMPLATES[0];
    const slotLabel = (SLOTS.find(x => x.id === this.data.slotId) || {}).label || '';
    const occ = this.data.occasion;
    const glow = animKind === 'none' ? 0 : 0.5 + 0.5 * Math.sin(2 * Math.PI * t);
    const W = L.W;
    const H = L.H;

    // 背景：三段渐变 + 两团柔光（动效时轻微呼吸）
    const grad = ctx.createLinearGradient(0, 0, 0, H);
    grad.addColorStop(0, tpl.bg[0]);
    grad.addColorStop(0.55, tpl.bg[1]);
    grad.addColorStop(1, tpl.bg[2]);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);
    this._drawTexture(ctx, tpl, W, H);
    this._drawDecor(ctx, occ, W, H);
    ctx.globalAlpha = 0.13 + 0.05 * glow;
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath();
    ctx.arc(-W * 0.08, -H * 0.05, W * 0.24, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(W * 1.05, H * 0.42, W * 0.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;

    // 顶部标题（楷体优先字体栈 + 加字距）：有节日/节气时用之
    ctx.textAlign = 'center';
    ctx.fillStyle = tpl.text;
    ctx.font = `bold ${L.titleFont}px ${TITLE_FONT}`;
    this._drawSpacedText(ctx, occ || slotLabel, W / 2, L.titleY, L.titleFont * 0.16);
    ctx.fillStyle = tpl.sub;
    ctx.font = `${L.dateFont}px sans-serif`;
    ctx.fillText(`${this.data.dateText} · ${this.data.lunarText}`, W / 2, L.dateY);

    // 照片卡：白底圆角相框，内部按张数分格（各帧相同）
    const frame = L.frame;
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.10)';
    ctx.shadowBlur = 28;
    ctx.shadowOffsetY = 10;
    this._pathRound(ctx, frame.x, frame.y, frame.w, frame.h, frame.r);
    ctx.fillStyle = '#FFFFFF';
    ctx.fill();
    ctx.restore();

    const inner = { x: frame.x + 24, y: frame.y + 24, w: frame.w - 48, h: frame.h - 48 };
    const cells = this._photoCells(this.data.photos.length, inner);
    // 照片缓推（Ken Burns）：呼吸式推近 1 → 1.05 → 1，与循环无缝衔接（cos 相位保证首尾同帧）
    // contain 适配时不缩放（保证完整显示），仅 cover 裁切模式做缓推
    const photoZoom = animKind === 'none' ? 1 : 1 + 0.05 * (0.5 - 0.5 * Math.cos(2 * Math.PI * t));
    const fit = this.data.fitMode;
    const avg = this._photoAvg || [];
    for (let i = 0; i < cells.length && i < imgs.length; i++) {
      this._drawCover(ctx, imgs[i], cells[i], fit === 'cover' ? photoZoom : 1, fit, avg[i]);
    }

    // 祝福语（动效作用区）：呼吸 = 透明度+暖光晕正弦脉动；逐字 = 前 60% 时间线打字，其后停留
    const lines = this._wrapText(ctx, this.data.blessingText.trim(), inner.w, L.blessFont).slice(0, 2);
    ctx.fillStyle = tpl.text;
    ctx.font = `bold ${L.blessFont}px sans-serif`;
    if (animKind === 'breath') {
      ctx.globalAlpha = 0.78 + 0.22 * glow;
      ctx.shadowColor = tpl.bg[2];
      ctx.shadowBlur = 8 + 16 * glow;
    } else {
      ctx.globalAlpha = 1;
    }
    const totalChars = lines.reduce((n, l) => n + l.length, 0);
    const shown = animKind === 'typein'
      ? Math.round(totalChars * Math.min(t / TYPEIN_RAMP, 1))
      : Infinity;
    let used = 0;
    for (let i = 0; i < lines.length; i++) {
      let text = lines[i];
      if (used + text.length > shown) {
        text = text.slice(0, Math.max(0, shown - used));
      }
      used += lines[i].length;
      ctx.fillText(text, W / 2, L.blessY + i * L.blessLH);
    }
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;

    // 尾签：低调传播出口
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = tpl.sub;
    ctx.font = `${L.tailFont}px sans-serif`;
    ctx.fillText(TAIL_SIGN, W / 2, L.tailY);
    ctx.globalAlpha = 1;

    // 季节粒子压轴（仅动效）：冬雪 / 春花 / 秋叶
    if (animKind !== 'none') this._drawParticles(ctx, t, W, H);
  },

  /** 标题加字距绘制（逐字定位，向中线对称展开，营造"题字"感） */
  _drawSpacedText(ctx, text, cx, y, spacing) {
    const chars = String(text).split('');
    const widths = chars.map(c => ctx.measureText(c).width);
    const total = widths.reduce((a, b) => a + b, 0) + spacing * Math.max(0, chars.length - 1);
    let x = cx - total / 2;
    chars.forEach((c, i) => {
      ctx.fillText(c, x + widths[i] / 2, y);
      x += widths[i] + spacing;
    });
  },

  /** 模板纹理：diag 斜线 / dots 圆点（低透明度铺底，拉开模板观感差异） */
  _drawTexture(ctx, tpl, W, H) {
    if (tpl.tex === 'diag') {
      ctx.globalAlpha = 0.05;
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 2;
      for (let x = -H; x < W; x += 46) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x + H, H);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    } else if (tpl.tex === 'dots') {
      ctx.globalAlpha = 0.07;
      ctx.fillStyle = '#FFFFFF';
      for (let y = 30; y < H; y += 44) {
        const shift = (Math.floor(y / 44) % 2) * 22;
        for (let x = 20 + shift; x < W; x += 44) {
          ctx.beginPath();
          ctx.arc(x, y, 3, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.globalAlpha = 1;
    }
  },

  /** 节日/节气主题装饰：按名称关键词在角落画应景小元素（锚点用画幅比例，双版式通用） */
  _drawDecor(ctx, occName, W, H) {
    const name = occName || '';
    const isWinter = name === '小雪' || name === '大雪' || name === '冬至' || name === '小寒' || name === '大寒' || name === '圣诞节';
    const isSpring = name === '立春' || name === '春分';
    const isAutumnLeaf = name === '立秋' || name === '秋分' || name === '寒露' || name === '霜降';
    if (name.indexOf('春节') > -1 || name === '元宵节') {
      this._drawLantern(ctx, Math.round(W * 0.11), Math.round(H * 0.105), 1);
      this._drawLantern(ctx, Math.round(W * 0.89), Math.round(H * 0.105), 1);
    } else if (name.indexOf('中秋') > -1) {
      this._drawMoon(ctx, Math.round(W * 0.86), Math.round(H * 0.16), Math.round(W * 0.055));
    } else if (name.indexOf('重阳') > -1) {
      this._drawFlower(ctx, Math.round(W * 0.12), Math.round(H * 0.87), 52, '#E8B84B');
    } else if (isWinter) {
      this._drawSnowflake(ctx, Math.round(W * 0.12), Math.round(H * 0.105), 34, 0.5);
      this._drawSnowflake(ctx, Math.round(W * 0.9), Math.round(H * 0.94), 26, 0.4);
    } else if (isSpring) {
      this._drawFlower(ctx, Math.round(W * 0.12), Math.round(H * 0.11), 40, '#F7B8C4');
    } else if (isAutumnLeaf) {
      this._drawLeaf(ctx, Math.round(W * 0.12), Math.round(H * 0.11), '#E8A25A');
      this._drawLeaf(ctx, Math.round(W * 0.88), Math.round(H * 0.13), '#D98A3E');
    }
  },

  _drawLantern(ctx, x, y, s) {
    ctx.save();
    ctx.globalAlpha = 0.55;
    ctx.strokeStyle = '#F5C042';
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(x, y - 46 * s); ctx.lineTo(x, y - 24 * s); ctx.stroke();
    ctx.fillStyle = '#E23B3B';
    ctx.beginPath(); ctx.ellipse(x, y, 34 * s, 28 * s, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#F5C042';
    ctx.fillRect(x - 14 * s, y - 30 * s, 28 * s, 8 * s);
    ctx.fillRect(x - 10 * s, y + 26 * s, 20 * s, 6 * s);
    ctx.beginPath(); ctx.moveTo(x, y + 32 * s); ctx.lineTo(x, y + 52 * s); ctx.stroke();
    ctx.restore();
  },

  _drawSnowflake(ctx, x, y, r, alpha) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 4;
    for (let a = 0; a < 6; a++) {
      const ang = a * Math.PI / 3;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x + Math.cos(ang) * r, y + Math.sin(ang) * r);
      ctx.stroke();
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  },

  _drawFlower(ctx, x, y, r, color) {
    ctx.save();
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = color;
    for (let a = 0; a < 5; a++) {
      const ang = a * Math.PI * 2 / 5;
      ctx.beginPath();
      ctx.ellipse(x + Math.cos(ang) * r * 0.6, y + Math.sin(ang) * r * 0.6, r * 0.42, r * 0.3, ang, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#FFF3DC';
    ctx.beginPath(); ctx.arc(x, y, r * 0.22, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  },

  _drawLeaf(ctx, x, y, color) {
    ctx.save();
    ctx.globalAlpha = 0.5;
    ctx.translate(x, y);
    ctx.rotate(Math.PI / 5);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(0, 0, 30, 13, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(122, 74, 16, 0.5)';
    ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(-26, 0); ctx.lineTo(26, 0); ctx.stroke();
    ctx.restore();
  },

  _drawMoon(ctx, x, y, r) {
    ctx.save();
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = '#F7E8B5';
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = '#E8D18F';
    ctx.beginPath(); ctx.arc(x - r * 0.3, y - r * 0.2, r * 0.18, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(x + r * 0.25, y + r * 0.3, r * 0.12, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  },

  /**
   * 季节粒子（仅动效）：冬雪 / 春花 / 秋叶。位置为 t 的周期函数——
   * 下落跨越次数取整数，保证 t=1 与 t=0 位置一致（GIF 无缝循环）。
   */
  _drawParticles(ctx, t, W, H) {
    const m = new Date().getMonth() + 1;
    let color = '';
    let count = 0;
    let shape = 'dot';
    if (m === 12 || m <= 2) { color = 'rgba(255,255,255,0.9)'; count = 14; shape = 'dot'; }
    else if (m >= 3 && m <= 5) { color = 'rgba(247,184,196,0.85)'; count = 10; shape = 'petal'; }
    else if (m >= 9 && m <= 11) { color = 'rgba(232,162,90,0.85)'; count = 10; shape = 'petal'; }
    else return; // 夏季不加粒子，避免画面噪
    const frac = (v) => v - Math.floor(v);
    for (let i = 0; i < count; i++) {
      const h1 = frac(Math.sin(i * 127.1) * 43758.5453);
      const h2 = frac(Math.sin(i * 311.7) * 12543.123);
      const h3 = frac(Math.sin(i * 74.7) * 23421.631);
      const speed = 1 + Math.round(h2); // 整数次跨越 → 循环首尾无缝
      const y = ((h1 + t * speed) % 1) * H;
      const x = h2 * W + Math.sin(2 * Math.PI * (t + h3)) * W * 0.035;
      const size = 6 + h3 * 10;
      ctx.globalAlpha = 0.45 + 0.3 * Math.sin(2 * Math.PI * (t * 2 + h1));
      ctx.fillStyle = color;
      if (shape === 'dot') {
        ctx.beginPath();
        ctx.arc(x, y, size / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(t * Math.PI * 2 + h1 * 6.28);
        ctx.beginPath();
        ctx.ellipse(0, 0, size * 0.7, size * 0.35, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }
    ctx.globalAlpha = 1;
  },

  /** 照片分格：1 张满幅 / 2 张上下 / 3 张一上二下 / 4 张田字 */
  _photoCells(n, inner) {
    const gap = 12;
    const halfW = (inner.w - gap) / 2;
    const halfH = (inner.h - gap) / 2;
    if (n <= 1) return [inner];
    if (n === 2) {
      return [
        { x: inner.x, y: inner.y, w: inner.w, h: halfH },
        { x: inner.x, y: inner.y + halfH + gap, w: inner.w, h: halfH }
      ];
    }
    if (n === 3) {
      return [
        { x: inner.x, y: inner.y, w: inner.w, h: halfH },
        { x: inner.x, y: inner.y + halfH + gap, w: halfW, h: halfH },
        { x: inner.x + halfW + gap, y: inner.y + halfH + gap, w: halfW, h: halfH }
      ];
    }
    return [
      { x: inner.x, y: inner.y, w: halfW, h: halfH },
      { x: inner.x + halfW + gap, y: inner.y, w: halfW, h: halfH },
      { x: inner.x, y: inner.y + halfH + gap, w: halfW, h: halfH },
      { x: inner.x + halfW + gap, y: inner.y + halfH + gap, w: halfW, h: halfH }
    ];
  },

  _pathRound(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  },

  /**
   * 圆角裁切绘制；fit='cover' 裁切铺满（zoom>1 向内缓推），fit='contain' 完整显示
   * （均色底衬 + 居中完整呈现，人像不被裁切）。
   */
  _drawCover(ctx, img, cell, zoom, fit, avgColor) {
    ctx.save();
    this._pathRound(ctx, cell.x, cell.y, cell.w, cell.h, 20);
    ctx.clip();
    const iw = img.width || 1;
    const ih = img.height || 1;
    if (fit === 'contain') {
      ctx.fillStyle = avgColor || '#C8B89A';
      ctx.fillRect(cell.x, cell.y, cell.w, cell.h);
      const fs = Math.min(cell.w / iw, cell.h / ih);
      const dw = iw * fs;
      const dh = ih * fs;
      ctx.drawImage(img, cell.x + (cell.w - dw) / 2, cell.y + (cell.h - dh) / 2, dw, dh);
    } else {
      const scale = Math.max(cell.w / iw, cell.h / ih) * (zoom || 1);
      const sw = cell.w / scale;
      const sh = cell.h / scale;
      const sx = (iw - sw) / 2;
      const sy = (ih - sh) / 2;
      ctx.drawImage(img, sx, sy, sw, sh, cell.x, cell.y, cell.w, cell.h);
    }
    ctx.restore();
  },

  /** CJK 逐字折行（空格也按字宽计，不特判换行符） */
  _wrapText(ctx, text, maxWidth, fontPx) {
    ctx.font = `bold ${fontPx}px sans-serif`;
    const lines = [];
    let line = '';
    for (const ch of String(text)) {
      if (ch === '\n' || ctx.measureText(line + ch).width > maxWidth) {
        lines.push(line);
        line = ch === '\n' ? '' : ch;
      } else {
        line += ch;
      }
    }
    if (line) lines.push(line);
    return lines;
  },

  // ---------- 第 3 步：发送 / 保存 ----------

  /** 发送：静图走图片面板直发；动图走 GIF 套件验证过的文件分享（聊天中自动播放） */
  sendToFriend() {
    if (!this.data.outSrc) return;

    if (this.data.outIsGif) {
      if (wx.shareFileMessage) {
        wx.shareFileMessage({
          filePath: this.data.outSrc,
          fileName: '今日问候.gif',
          success: () => {
            analytics.track('greeting_share', { via: 'file' });
          },
          fail: err => {
            if (err && /cancel/i.test(err.errMsg || '')) return;
            wx.showModal({
              title: '转发',
              content: '当前微信版本不支持直接转发动图，已帮你保存到相册，从相册发给亲友即可',
              showCancel: false,
              success: () => this.saveToAlbum()
            });
          }
        });
      } else {
        this.saveToAlbum();
      }
      return;
    }

    if (!wx.canIUse || !wx.canIUse('showShareImageMenu')) {
      this.saveToAlbum();
      return;
    }
    wx.showShareImageMenu({
      path: this.data.outSrc,
      success: () => {
        analytics.track('greeting_share', { via: 'menu' });
      },
      fail: err => {
        if (err && /cancel/i.test(err.errMsg || '')) return;
        wx.showToast({ title: '没发出去，已帮你保存到相册', icon: 'none' });
        this.saveToAlbum();
      }
    });
  },

  saveToAlbum() {
    const that = this;
    if (!this.data.outSrc || this.data.saving) return;
    this.setData({ saving: true });
    wx.saveImageToPhotosAlbum({
      filePath: this.data.outSrc,
      success() {
        that.setData({ saving: false });
        analytics.track('greeting_save', { gif: that.data.outIsGif ? 1 : 0 });
        wx.showToast({
          title: that.data.outIsGif ? '已存相册，发亲友会动哦' : '已保存到相册',
          icon: 'none',
          duration: 2200
        });
      },
      fail(err) {
        that.setData({ saving: false });
        if (err && /auth/i.test(err.errMsg || '')) {
          wx.showModal({
            title: '需要相册权限',
            content: '打开"添加到相册"权限，才能把问候图存下来哦',
            confirmText: '去设置',
            success(r) {
              if (r.confirm) wx.openSetting();
            }
          });
        } else if (!(err && /cancel/i.test(err.errMsg || ''))) {
          wx.showToast({ title: '保存失败，再试一次', icon: 'none' });
        }
      }
    });
  },

  backToEdit() {
    this.setData({ step: 2 });
  },

  restart() {
    this.setData({ step: 1 });
  },

  onShareAppMessage() {
    analytics.trackShare('greeting', 'friend');
    const headWord = this.data.occasion || this.data.slotLabel;
    return {
      title: `我做了张${headWord}问候，你也来一张？`,
      path: `/pkgGreeting/pages/greeting/greeting?src=share&tpl=${this.data.tplId}`,
      // 专属 5:4 封面（标题+照片+祝福语全可见）；未生成过封面时兜底默认截图
      imageUrl: this.data.coverSrc || ''
    };
  },

  onShareTimeline() {
    analytics.trackShare('greeting', 'timeline');
    const headWord = this.data.occasion || this.data.slotLabel;
    return {
      title: `我做了张${headWord}问候，你也来一张？`,
      imageUrl: this.data.coverSrc || ''
    };
  }
});
