'use strict';
/**
 * 学习通作业总览 · 本地版
 * 零依赖：只用 Node 内置模块。
 * 负责：密码登录学习通 → 抓作业聚合页 → 解析 → 以 JSON 提供给前端。
 */

const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec, execFile } = require('child_process');

const DIR = __dirname;
const PORT = Number(process.env.PORT || 7788);
const SESSION_FILE = path.join(DIR, '.session.json');
const CACHE_TTL = 5 * 60 * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const WORK_URL = 'https://mooc1-api.chaoxing.com/work/stu-work';
const EXAM_URL = 'https://mooc1-api.chaoxing.com/phone/moocAnalysis/examList';
const NOTICE_URL = 'https://notice.chaoxing.com/pc/notice/getNoticeList';
const COURSE_URL = 'https://mooc1-api.chaoxing.com/mycourse/backclazzdata?view=json&mcode=';

/* ------------------------------------------------------------------ *
 * cookie 罐
 * ------------------------------------------------------------------ */
const jar = new Map();

function loadSession() {
  try {
    const data = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    Object.entries(data.cookies || {}).forEach(([k, v]) => jar.set(k, v));
    return data;
  } catch (e) { return {}; }
}

function saveSession(extra) {
  const data = Object.assign({}, extra || {}, {
    cookies: Object.fromEntries(jar),
    savedAt: Date.now()
  });
  try { fs.writeFileSync(SESSION_FILE, JSON.stringify(data, null, 2), 'utf8'); } catch (e) {}
}

function cookieHeader() {
  return [...jar.entries()].map(([k, v]) => k + '=' + v).join('; ');
}

function absorbCookies(setCookie) {
  (setCookie || []).forEach(line => {
    const m = String(line).match(/^\s*([^=;]+)=([^;]*)/);
    if (m) jar.set(m[1].trim(), m[2]);
  });
}

/* ------------------------------------------------------------------ *
 * HTTP 封装（手动处理跳转与 cookie）
 * ------------------------------------------------------------------ */
function request(url, opts = {}, depth = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('URL 非法')); }

    const mod = u.protocol === 'http:' ? http : https;
    const headers = Object.assign({
      'User-Agent': UA,
      'Accept': 'text/html,application/json;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      'Cookie': cookieHeader()
    }, opts.headers || {});

    const req = mod.request({
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers,
      timeout: 20000
    }, res => {
      absorbCookies(res.headers['set-cookie']);
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const loc = res.headers.location;
        if (res.statusCode >= 300 && res.statusCode < 400 && loc && depth < 5) {
          const next = new URL(loc, url).toString();
          return resolve(request(next, Object.assign({}, opts, { method: 'GET', body: null }), depth + 1));
        }
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
    });

    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/* ------------------------------------------------------------------ *
 * 登录
 * ------------------------------------------------------------------ */
const AES_KEY = Buffer.from('u2oh6Vu^HWe4_AES', 'utf8');

function aesEncrypt(text) {
  const cipher = crypto.createCipheriv('aes-128-cbc', AES_KEY, AES_KEY);
  return Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]).toString('base64');
}

async function login(phone, password) {
  jar.clear();
  await request('https://passport2.chaoxing.com/login?fid=-1').catch(() => {});

  const body = new URLSearchParams({
    fid: '-1',
    uname: aesEncrypt(phone),
    password: aesEncrypt(password),
    refer: 'http%3A%2F%2Fi.mooc.chaoxing.com',
    t: 'true',
    forbidotherlogin: '0',
    validate: '',
    doubleFactorLogin: '0',
    independentId: '0',
    independentNameId: '0'
  }).toString();

  const res = await request('https://passport2.chaoxing.com/fanyalogin', {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Requested-With': 'XMLHttpRequest',
      'Origin': 'https://passport2.chaoxing.com',
      'Referer': 'https://passport2.chaoxing.com/login?fid=-1'
    }
  });

  let data = {};
  try { data = JSON.parse(res.body); } catch (e) {}

  if (data.status !== true) {
    const msg = data.msg || data.message || '账号或密码不对，或被风控拦了';
    throw new Error('LOGIN_FAILED:' + msg);
  }

  saveSession({ phone });
  return true;
}

/* ------------------------------------------------------------------ *
 * 抓取 + 解析
 * ------------------------------------------------------------------ */
const STATUS_TODO = ['未提交', '未交', '待提交', '未完成', '待重做', '已驳回', '未开始', '进行中'];
const STATUS_DONE = ['待批阅', '已完成', '已提交', '已互评', '已通过', '已批阅', '完成'];
const STATUS_EXPIRED = ['已过期', '已截止', '已结束'];
const ALL_STATUS = new Set([].concat(STATUS_TODO, STATUS_DONE, STATUS_EXPIRED));

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => (ENTITIES[name.toLowerCase()] !== undefined ? ENTITIES[name.toLowerCase()] : m));
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function classify(status) {
  if (STATUS_TODO.indexOf(status) >= 0) return 'todo';
  if (STATUS_EXPIRED.indexOf(status) >= 0) return 'todo';
  return 'done';
}

function parseRemain(text) {
  if (!text) return null;
  const t = String(text).replace(/\s+/g, '');
  if (/已(截止|过期|结束)/.test(t)) return -1;
  let ms = 0, hit = false;
  [[/(\d+)\s*天/, 86400000], [/(\d+)\s*(?:小时|时)/, 3600000],
   [/(\d+)\s*分/, 60000], [/(\d+)\s*秒/, 1000]].forEach(([re, unit]) => {
    const m = t.match(re);
    if (m) { ms += Number(m[1]) * unit; hit = true; }
  });
  return hit ? ms : null;
}

function parseWorkPage(html) {
  const items = [];
  const seen = new Set();
  const liRe = /<li\b[^>]*\bdata="([^"]*)"[^>]*>([\s\S]*?)<\/li>/gi;
  let m;

  while ((m = liRe.exec(html))) {
    const url = decodeEntities(m[1]);
    const body = m[2];
    const title = stripTags((body.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i) || [])[1]);
    if (!title) continue;

    let status = '', course = '', remain = '';
    const spanRe = /<span\b[^>]*>([\s\S]*?)<\/span>/gi;
    let s;
    while ((s = spanRe.exec(body))) {
      const t = stripTags(s[1]);
      if (!t) continue;
      if (!status && ALL_STATUS.has(t)) status = t;
      else if (!course && /^《.*》$/.test(t)) course = t;
      else if (!remain && /剩余|已截止|已过期/.test(t)) remain = t;
    }

    const q = queryOf(url);
    const id = q.taskrefId || q.workId || url;
    if (seen.has(id)) continue;
    seen.add(id);

    const expired = STATUS_EXPIRED.indexOf(status) >= 0;
    const remainMs = expired ? -1 : parseRemain(remain);

    items.push({
      id, title,
      status: status || '未知',
      kind: classify(status),
      expired,
      remainMs,
      courseRaw: course.replace(/^《|》$/g, ''),
      courseId: q.courseId || '',
      classId: q.clazzId || '',
      url
    });
  }
  return items;
}

// 考试列表页：一行一个 <tr data="/exam/phone/task-exam?..." title="考试名">，第三格是状态
function parseExamPage(html) {
  const items = [];
  const rowRe = /<tr\b[^>]*\bdata="([^"]*)"[^>]*\btitle="([^"]*)"[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = rowRe.exec(html))) {
    const title = decodeEntities(m[2]).trim();
    if (!title) continue;

    const cells = (m[3].match(/<td\b[^>]*>([\s\S]*?)<\/td>/gi) || []).map(stripTags);
    const status = cells.find(t => ALL_STATUS.has(t)) || '未知';
    const url = decodeEntities(m[1]);
    const q = queryOf(url);

    items.push({
      id: 'exam-' + (q.taskrefId || url),
      title,
      status,
      kind: classify(status),
      expired: STATUS_EXPIRED.indexOf(status) >= 0,
      remainMs: null,                      // 列表页不给截止时间
      courseRaw: '',
      courseId: q.courseId || '',
      classId: q.classId || '',
      url: /^https?:/i.test(url) ? url : 'https://mooc1-api.chaoxing.com' + url,
      taskrefId: q.taskrefId || '',
      isExam: true
    });
  }
  return items;
}

// 收件箱的通知带考试时间区间：新通知在 cparams 里给毫秒时间戳，
// 老通知只在正文写「考试时间：11-11 21:09 至 11-13 21:09」
// shortcut: 正文不带年份时按今年算，跨年那几天会差一年，要精确就等 cparams 齐全
function noticeSpan(n) {
  let cp = {};
  try { cp = JSON.parse((n.extendParam || {}).cparams || '{}'); } catch (e) {}
  const c = (cp.funConfig || {}).content || {};
  if (c.startTime && c.endTime) return { start: Number(c.startTime), end: Number(c.endTime) };

  const ds = String(n.content || '').match(/(?:\d{4}-)?\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?/g) || [];
  if (ds.length < 2) return null;
  const y = new Date().getFullYear();
  const ts = ds.slice(0, 2).map(s => {
    const m = s.match(/^(?:(\d{4})-)?(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    return m ? new Date(Number(m[1] || y), Number(m[2]) - 1, Number(m[3]),
      Number(m[4]), Number(m[5]), Number(m[6] || 0)).getTime() : 0;
  });
  return ts[0] && ts[1] ? { start: ts[0], end: ts[1] } : null;
}

// 翻收件箱拿「考试 id → 时间区间」，拿不到就返回 {}，别影响作业列表
async function examTimes() {
  const out = {};
  const fields = 'type=0&notice_type=&lastValue=%LAST%&sort=&folderUUID=&kw=&startTime=&endTime=' +
    '&gKw=&gName=&year=&tag=&fidsCode=&queryFolderNoticePrevYear=&filterSenderPuids=&filterTags=';
  try {
    let last = '';
    for (let page = 0; page < 8; page++) {
      const res = await request(NOTICE_URL, {
        method: 'POST',
        body: fields.replace('%LAST%', encodeURIComponent(last)),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'XMLHttpRequest' }
      });
      const n = (JSON.parse(res.body || '{}').notices) || {};
      const list = n.list || [];
      if (!list.length) break;

      list.forEach(x => {
        const span = noticeSpan(x);
        if (!span) return;
        let att = [];
        try { att = JSON.parse(x.attachment || '[]'); } catch (e) { return; }
        att.forEach(a => {
          const w = a.att_web || {};
          // 第一页是最新的，同一场考试有提醒+原通知两条，留最新的
          if (w.examOrWork === 'exam' && w.examOrWorkId && !out[w.examOrWorkId]) out[w.examOrWorkId] = span;
        });
      });

      if (!n.lastGetId || n.lastGetId === last) break;
      last = n.lastGetId;
    }
  } catch (e) { /* 收件箱不通就算了，考试照常显示，只是没有时间 */ }
  return out;
}

function queryOf(url) {
  const out = {};
  const i = url.indexOf('?');
  if (i < 0) return out;
  url.slice(i + 1).split('#')[0].split('&').forEach(pair => {
    const j = pair.indexOf('=');
    if (j < 0) return;
    try {
      out[decodeURIComponent(pair.slice(0, j))] = decodeURIComponent(pair.slice(j + 1));
    } catch (e) {}
  });
  return out;
}

function parseCourses(text) {
  const map = {};
  let data;
  try { data = JSON.parse(text); } catch (e) { return map; }
  (data.channelList || []).forEach(ch => {
    const content = ch.content || {};
    ((content.course && content.course.data) || []).forEach(co => {
      const id = String(co.courseId || co.id || '');
      const name = co.name || '';
      if (id && name) map[id] = String(name);
    });
  });
  return map;
}

// 考试接口按 courseId + classId 查，classId 就是 channel 的 key
function parseCourseClasses(text) {
  const out = [];
  let data;
  try { data = JSON.parse(text); } catch (e) { return out; }
  (data.channelList || []).forEach(ch => {
    const list = ((ch.content || {}).course || {}).data || [];
    const courseId = list[0] && list[0].id;
    if (courseId && ch.key) out.push({ courseId: String(courseId), classId: String(ch.key) });
  });
  return out;
}

async function fetchHomework() {
  const res = await request(WORK_URL);
  const html = res.body || '';

  // 正常页面一定带「作业列表」标题或至少一条 li[data]；
  // 否则就是被重定向到了登录页（登录页也可能很长，不能只看长度）
  const isWorkPage = /作业列表/.test(html) || /<li\b[^>]*\bdata=/.test(html);
  if (!isWorkPage) throw new Error('NEED_LOGIN');

  const items = parseWorkPage(html);

  let courses = {}, classes = [];
  try {
    const c = await request(COURSE_URL);
    const text = c.body || '';
    courses = parseCourses(text);
    classes = parseCourseClasses(text);
  } catch (e) { /* 课程名拿不到就用截断名 */ }

  // 拿不到课程列表就退回用作业里的 courseId/classId
  if (!classes.length) classes = items.map(it => ({ courseId: it.courseId, classId: it.classId }));

  // 考试不单独开一页：按课程逐个抓考试列表，哪门挂了就当它没考试
  const examLists = await Promise.all(classes.map(c => {
    if (!c.courseId || !c.classId) return [];
    return request(EXAM_URL + '?courseId=' + c.courseId + '&classId=' + c.classId)
      .then(r => parseExamPage(r.body || ''))
      .catch(() => []);
  }));

  const seen = new Set(items.map(it => it.id));
  examLists.flat().forEach(e => { if (!seen.has(e.id)) { seen.add(e.id); items.push(e); } });

  // 考试时间区间只有收件箱里有，按考试 id 补到列表上
  const times = await examTimes();
  items.forEach(it => {
    const t = it.isExam ? times[it.taskrefId] : null;
    if (!t) return;
    it.startMs = t.start;
    it.endMs = t.end;
    it.remainMs = t.end - Date.now();
  });

  return { items, courses, ts: Date.now() };
}

/* ------------------------------------------------------------------ *
 * 缓存 + 自动重登
 * ------------------------------------------------------------------ */
let cache = null;
let lastError = '';
const session = loadSession();

async function getHomework(force) {
  if (!force && cache && Date.now() - cache.ts < CACHE_TTL) return cache;

  try {
    cache = await fetchHomework();
    lastError = '';
    return cache;
  } catch (e) {
    if (String(e.message) === 'NEED_LOGIN' && session.phone && session.password) {
      await login(session.phone, session.password);
      cache = await fetchHomework();
      lastError = '';
      return cache;
    }
    lastError = String(e.message || e);
    throw e;
  }
}

/* ------------------------------------------------------------------ *
 * 题库：把已交作业的题目、正确答案、我的作答抓下来
 * ------------------------------------------------------------------ */
const DATA_DIR = path.join(DIR, 'data');
const BANK_FILE = path.join(DATA_DIR, 'bank.json');
const CFG_FILE = path.join(DIR, 'config.json');

function loadBank() {
  try { return JSON.parse(fs.readFileSync(BANK_FILE, 'utf8')); }
  catch (e) { return { updatedAt: 0, courses: {} }; }
}

function saveBank(bank) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(BANK_FILE, JSON.stringify(bank, null, 1), 'utf8');
}

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); }
  catch (e) { return null; }
}

function llmReady() {
  const c = loadConfig();
  return !!(c && c.apiKey && c.baseUrl && c.model);
}

/** 作业详情页地址就写在内联 JS 里，带 enc 签名；补上 isReport=false 一次拿全部题目 */
function extractLookUrl(html) {
  const m = html.match(/['"](\/work\/phone\/selectWorkQuestionYiPiYue\?[^'"]+)['"]/);
  if (!m) return '';
  const raw = m[1].replace(/&amp;/g, '&');
  if (!/[?&]workId=/.test(raw)) return '';       // 作业报告页里的 JS 拼接片段，不是完整详情地址
  const base = 'https://mooc1-api.chaoxing.com/mooc-ans' + raw;
  return base.replace(/&times=\d+/, '') + '&isReport=false&times=0';
}

/** 作业报告页：题目 id 在 <dl data="...">，任意点开一题会返回该题型整组题目详情 */
function workReportLook(html) {
  const attr = id => (html.match(new RegExp('id="' + id + '"[^>]*value="([^"]*)"')) || [])[1] || '';
  const first = (html.match(/<dl data="(\d+)"/) || [])[1];
  if (!first || !attr('answerId')) return '';
  return 'https://mooc1-api.chaoxing.com/mooc-ans/work/phone/selectWorkQuestionYiPiYue' +
    '?courseId=' + attr('courseId') + '&classId=' + attr('classId') + '&workId=' + attr('workId') +
    '&workAnswerId=' + attr('answerId') + '&questionLinkId=' + first + '&status=' + attr('stutus') +
    '&isReport=false&mooc=1&times=' + (attr('times') || '0') + '&isAccessibility=&ut=s';
}

/** 取 class 命中的元素内部 HTML；同名标签嵌套时按深度配对，避免被内层闭合标签截断 */
function classInner(html, cls) {
  const out = [];
  const re = new RegExp('<([a-z0-9]+)\\b[^>]*class=["\'][^"\']*\\b' + cls + '\\b[^"\']*["\'][^>]*>', 'gi');
  let m;
  while ((m = re.exec(html))) {
    const endRe = new RegExp('<\\/?' + m[1] + '\\b[^>]*>', 'gi');
    endRe.lastIndex = re.lastIndex;
    let depth = 1, c;
    while ((c = endRe.exec(html))) {
      if (c[0][1] === '/') depth--;
      else if (!/\/>$/.test(c[0])) depth++;
      if (!depth) { out.push(html.slice(re.lastIndex, c.index)); re.lastIndex = endRe.lastIndex; break; }
    }
  }
  return out;
}

function asJudge(s) {
  s = String(s == null ? '' : s).trim();
  if (/^(对|正确|√|true|是)$/i.test(s)) return '对';
  if (/^(错|错误|×|false|否)$/i.test(s)) return '错';
  return '';
}

function parseQuestions(html) {
  const marks = [...html.matchAll(/<div[^>]*id="questionBlock(\d+)"[^>]*>/g)];
  const out = [];

  marks.forEach((mk, i) => {
    const block = html.slice(mk.index, i + 1 < marks.length ? marks[i + 1].index : html.length);
    const meta = stripTags((block.match(/<span class="stemGray">([\s\S]*?)<\/span>/) || [])[1] || '');
    const stem = stripTags((block.match(/<div[^>]*class="[^"]*qtContent[^"]*"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '');
    if (!stem) return;

    // rightAnswerContent 才是平台标准答案；right_v1.png 只是“这题用户选对了”的图标，答错时不会出现在正确项上
    const rightHtml = classInner(block, 'rightAnswerContent');
    const answer = rightHtml.map(stripTags).filter(Boolean).join('\n');
    const officialAnalysis = classInner(block, 'qtAnalysis').map(stripTags).filter(Boolean).join('\n');

    const options = block.split('<div class="optionCon">').slice(1).map(part => ({
      correct: /right_v1\.png/.test(part.slice(0, 400)),
      // 选项文本自带 "A." 前缀，去掉避免渲染成 "A. A. xxx"
      // 单选题的选项容器是 div，判断题用的是 p；只认 div 会把整组判断题选项丢掉。
      text: stripTags((part.match(/<(?:div|p)[^>]*class="[^"]*qtDetail[^"]*"[^>]*>([\s\S]*?)<\/(?:div|p)>/) || [])[1] || '')
        .replace(/^[A-Da-dＡ-Ｄ][.．、)）:：]\s*/, '')
    })).filter(o => o.text);

    const type = (meta.match(/[（(]([^，,）)]+)/) || [])[1] || '';
    if (answer) {
      if (/判断/.test(type)) {
        const right = asJudge(answer);
        options.forEach(o => { o.correct = !!right && asJudge(o.text) === right; });
      } else if (/单选|多选/.test(type)) {
        const keys = answer.toUpperCase().match(/[A-F]/g) || [];
        options.forEach((o, n) => { o.correct = keys.includes(String.fromCharCode(65 + n)); });
      }
    }

    // 填空题每个空、主观题整段作答都带 stuAnswerContent；选择题这里只有字母
    const stu = classInner(block, 'stuAnswerContent').map(stripTags).filter(Boolean);
    let myAnswer = stu.join('\n');
    if (!myAnswer) {
      const plain = stripTags(block);
      const at = plain.indexOf('我的答案');
      myAnswer = at >= 0
        ? plain.slice(at + 4).replace(/^[：:\s]+/, '').split(/得\s*[\d.]+\s*分|教师批阅|正确答案/)[0].trim()
        : '';
    }

    out.push({
      qid: mk[1],
      type,
      score: (meta.match(/([\d.]+)\s*分/) || [])[1] || '',
      stem,
      options,
      answer,
      myAnswer,
      officialAnalysis,
      analysis: '',
      points: []
    });
  });

  return out;
}

/** 客观题标准答案指纹：用来判断旧 AI 解析是不是在“答案缺失或标错”的前提下生成的 */
function officialKey(q) {
  const type = String(q.type || '');
  if (/判断/.test(type)) {
    const marked = (q.options || []).find(o => o.correct);
    return asJudge(marked ? marked.text : q.answer);
  }
  if (/单选|多选/.test(type)) {
    const keys = (q.options || []).map((o, i) => (o.correct ? String.fromCharCode(65 + i) : '')).filter(Boolean).join('');
    if (keys) return keys;
    const raw = String(q.answer || '').toUpperCase().match(/[A-F]/g) || [];
    return [...new Set(raw)].sort().join('');
  }
  return '';
}

/** 考试的「查看详情」是单题页：一题一次请求，题干/选项/我的答案/正确答案都在里面 */
function parseExamQuestion(html) {
  const block = (html.match(/<div class="answerScroll[^"]*"[^>]*>([\s\S]*?)<!-- 下一题 -->/) || [])[1] || html;
  const meta = stripTags((block.match(/<div class="tit"[^>]*>[\s\S]*?<span>([\s\S]*?)<\/span>/) || [])[1] || '');
  const stem = stripTags((block.match(/<i class="qtContent">([\s\S]*?)<\/i>/) || [])[1] || '');
  if (!stem) return null;                       // 公式截图的题干，抠不出文字，别进题库

  const correct = stripTags((block.match(/class="[^"]*correctAnswer[^"]*"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '');
  const options = [...block.matchAll(/<div class="optionCon[^"]*"[^>]*>([\s\S]*?)<\/div>/g)].map(m => {
    const t = stripTags(m[1]);
    const letter = (t.match(/^([A-Z])[.．、)）]/) || [])[1] || '';
    const text = t.replace(/^[A-Z][.．、)）:：]\s*/, '');
    return { text, correct: !!correct && (letter ? correct.indexOf(letter) >= 0 : text === correct) };
  }).filter(o => o.text);

  return {
    qid: (html.match(/class="answerScroll[^"]*"\s+data="(\d+)"/) || [])[1] || '',
    type: (meta.match(/[（(]([^，,）)]+)/) || [])[1] || '',
    score: (meta.match(/([\d.]+)\s*分/) || [])[1] || '',
    stem,
    options,
    myAnswer: stripTags((block.match(/<p class="stuAnswerContent">([\s\S]*?)<\/p>/) || [])[1] || ''),
    answer: options.length ? '' : correct,      // 填空/判断没有选项，正确答案单独留着
    analysis: '',
    points: []
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 考试页抓太密会收到【9010】验证码页（HTTP 202），撞上了等一会再试，别把账号搞进人机验证 */
async function examRequest(url, ref) {
  for (let i = 0; ; i++) {
    const res = await request(url, ref ? { headers: { Referer: ref } } : {});
    if (res.status !== 202 && !/【9010】/.test(res.body)) return res;
    if (i >= 2) throw new Error('被要求输入验证码');
    await sleep(20000);
  }
}

async function crawlExam(it, prevQs) {
  const task = await examRequest(it.url);        // 会跳到查看页，examAnswerId 在里面
  const answerId = (task.body.match(/examAnswerId=(\d+)/) || [])[1];
  if (!answerId) return [];

  const base = 'https://mooc1-api.chaoxing.com/exam-ans/exam/phone/look-detail?courseId=' + it.courseId +
    '&classId=' + it.classId + '&examId=' + it.taskrefId + '&examAnswerId=' + answerId;
  const ids = [...(await examRequest(base)).body.matchAll(/<li data="(\d+)">/g)].map(m => m[1]);

  // 已经抓过的题不再重复请求，只有新题才花额度
  const have = new Map((prevQs || []).map(q => [q.qid, q]));
  const got = new Map();
  for (const id of ids) {
    if (have.has(id) || got.has(id)) continue;
    try {
      const q = parseExamQuestion((await examRequest(base + '&isDetail=true&times=0&newVersion=1&questionLinkId=' + id, base)).body);
      if (q) got.set(id, q);
    } catch (e) { /* 这题拿不到下次再补 */ }
    await sleep(500);                            // 一题一次请求，快了会被要验证码
  }
  return ids.map(id => got.get(id) || have.get(id)).filter(Boolean);
}

async function crawlBank(onProgress) {
  // 已交的作业 + 已交的考试都进题库；没交的不碰（题目/答案也拿不到）
  const list = await getHomework(true);
  const items = list.items.filter(it =>
    it.isExam ? (it.status === '完成' || it.status === '待批阅') : it.status !== '未提交');

  const old = loadBank();
  const bank = { updatedAt: Date.now(), courses: {} };
  let done = 0;

  for (const it of items) {
    done++;
    if (onProgress) onProgress(done, items.length, it.title);

    let questions = [], courseId = it.courseId, workId = it.id;
    try {
      if (it.isExam) {
        workId = 'exam-' + it.taskrefId;
        const oldExam = ((old.courses[courseId] || {}).assignments || {})[workId];
        questions = await crawlExam(it, oldExam && oldExam.questions);
      } else {
        const task = await request(it.url);
        const look = extractLookUrl(task.body);
        const detailUrl = look || workReportLook(task.body);
        if (detailUrl) {
          questions = parseQuestions((await request(detailUrl)).body);
          const q = queryOf(detailUrl);
          courseId = q.courseId || it.courseId;
          workId = q.workId || it.id;             // 互评等页面拿不到详情
        }
      }
    } catch (e) {
      // 单个作业/考试失败不影响整体，但考试失败得留个痕迹，不然题库里悄悄少一门
      if (it.isExam) console.error('考试抓取失败：' + it.title + ' — ' + String(e.message || e));
    }
    if (!questions.length) continue;

    const course = bank.courses[courseId] || (
      bank.courses[courseId] = { name: list.courses[courseId] || it.courseRaw || '', summary: '', assignments: {} }
    );

    // 保留旧解析，按 qid 对齐
    const prev = (old.courses[courseId] && old.courses[courseId].assignments[workId]) || {};
    const prevMap = {};
    (prev.questions || []).forEach(p => { prevMap[p.qid] = p; });
    questions.forEach(qq => {
      const p = prevMap[qq.qid];
      if (!p) return;
      // 旧题库缺官方答案时 AI 可能按错答案写了解析，官方答案变了就别再沿用
      if (/单选|多选|判断/.test(String(qq.type || '')) && officialKey(p) !== officialKey(qq)) return;
      qq.analysis = p.analysis || '';
      qq.points = p.points || [];
      if (typeof p.aiAnswer === 'string') qq.aiAnswer = p.aiAnswer;
    });

    course.assignments[workId] = {
      workId,
      title: it.title,
      status: it.status,
      url: it.url,
      isExam: !!it.isExam,
      fetchedAt: Date.now(),
      questions
    };
    if (prev.summary && prev.questions && prev.questions.length === questions.length) course.summary = old.courses[courseId].summary || '';
  }

  saveBank(bank);
  return bank;
}

/* ------------------------------------------------------------------ *
 * 解析 / 知识点：调 OpenAI 兼容接口
 * ------------------------------------------------------------------ */
async function chat(messages) {
  const cfg = loadConfig();
  if (!cfg || !cfg.apiKey || !cfg.baseUrl || !cfg.model) throw new Error('还没配置 API：在 app/config.json 填 baseUrl / apiKey / model');

  const body = JSON.stringify({ model: cfg.model, temperature: 0.2, messages });
  const res = await new Promise((resolve, reject) => {
    const u = new URL(cfg.baseUrl.replace(/\/$/, '') + '/chat/completions');
    const req = https.request({
      hostname: u.hostname, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + cfg.apiKey, 'Content-Length': Buffer.byteLength(body) },
      timeout: 120000
    }, r => {
      let b = ''; r.setEncoding('utf8'); r.on('data', c => b += c);
      r.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('接口返回非 JSON：' + b.slice(0, 120))); } });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('模型接口超时')));
    req.write(body); req.end();
  });

  if (res.error) throw new Error(res.error.message || JSON.stringify(res.error).slice(0, 150));
  return (res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content) || '';
}

function parseJsonLoose(text) {
  const m = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = (m ? m[1] : text).trim();
  const start = raw.search(/[[\{]/);
  if (start < 0) return JSON.parse(raw);
  const end = raw.lastIndexOf(raw[start] === '[' ? ']' : '}');
  return JSON.parse(raw.slice(start, end + 1));
}

/** 平台没公布答案的客观题：后续只补一个 AI 参考答案，不把 AI 答案写进 official 字段。 */
function missingObjectiveAnswer(q) {
  const type = String(q.type || '');
  if (!/单选|多选|判断/.test(type) || q.answer) return false;
  if ((q.options || []).some(o => o.correct)) return false;
  return /判断/.test(type) || (q.options || []).length > 0;
}

function cleanAiAnswer(type, value) {
  const raw = String(value == null ? '' : value).trim();
  if (/判断/.test(type)) {
    if (/^(对|正确|√|true|是|a)$/i.test(raw)) return '对';
    if (/^(错|错误|×|false|否|b)$/i.test(raw)) return '错';
    return '';
  }
  // 只取独立的 A-F 字母段，避免把 "Answer: C" 里的 A、E 也当成选项。
  const runs = raw.toUpperCase().match(/(?<![A-Z])[A-F]+(?![A-Z])/g) || [];
  const unique = [...new Set(runs.join(''))].sort();
  if (/多选/.test(type)) return unique.join('');
  return /单选/.test(type) && unique.length === 1 ? unique[0] : '';
}

async function analyzeCourse(courseId, course, force) {
  const book = ((loadConfig() || {}).textbooks || {})[course.name] || '';
  const todo = [];
  Object.values(course.assignments).forEach(a => a.questions.forEach(q => {
    const needAnalysis = force || !q.analysis;
    const needAnswer = missingObjectiveAnswer(q) && (force || typeof q.aiAnswer !== 'string');
    if (needAnalysis || needAnswer) todo.push({ a, q, needAnalysis, needAnswer });
  }));
  // 题目解析、课程汇总、教材大纲三样都齐了才算没事可做
  if (!todo.length && course.summary && (!book || (course.outline && !force))) {
    return { analyzed: 0, answers: 0, summary: false, outline: !!course.outline };
  }

  let analyzed = 0;
  let answered = 0;
  for (let i = 0; i < todo.length; i += 6) {
    const batch = todo.slice(i, i + 6);
    const payload = batch.map((x, k) => ({
      i: k,
      course: course.name,
      type: x.q.type,
      stem: x.q.stem,
      options: x.q.options.map((o, n) => String.fromCharCode(65 + n) + '. ' + o.text),
      correct: x.q.options.filter(o => o.correct).map((o, n) => o.text),
      answer: x.q.answer || '',
      needAnalysis: x.needAnalysis,
      needAnswer: x.needAnswer
    }));

    const content = await chat([
      { role: 'system', content: '你是大学课程助教。只输出 JSON 数组，不要解释。格式：[{"i":0,"analysis":"2-4 句，讲清为什么","points":["知识点1","知识点2"],"aiAnswer":""}]。needAnalysis=true 时才填写 analysis 和 points，否则两者留空。仅当 needAnswer=true 时填写 aiAnswer：单选题只填一个选项字母，多选题按字母顺序连写（如 AC），判断题填“对”或“错”；正确和 answer 已提供时以它为准，没有依据或不确定就填空字符串，不要猜。原提交不是判分依据。所有公式必须写成 LaTeX：行内用 $...$，不要用纯文本下划线/波浪号/上标数字。' },
      { role: 'user', content: JSON.stringify(payload) }
    ]);

    let arr;
    try { arr = parseJsonLoose(content); } catch (e) { continue; }
    if (!Array.isArray(arr)) continue;
    arr.forEach(r => {
      const item = batch[r.i];
      if (!item) return;
      if (item.needAnalysis && typeof r.analysis === 'string' && r.analysis.trim()) {
        item.q.analysis = r.analysis.trim();
        item.q.points = Array.isArray(r.points) ? r.points.filter(p => typeof p === 'string').slice(0, 4) : [];
        analyzed++;
      }
      if (item.needAnswer && typeof r.aiAnswer === 'string') {
        item.q.aiAnswer = cleanAiAnswer(item.q.type, r.aiAnswer);
        if (item.q.aiAnswer) answered++;
      }
    });
  }

  // 课程级知识点汇总
  const allPoints = [];
  Object.values(course.assignments).forEach(a => a.questions.forEach(q => (q.points || []).forEach(p => allPoints.push(p))));
  if ((todo.some(x => x.needAnalysis) || !course.summary) && allPoints.length) {
    const text = await chat([
      { role: 'system', content: '你是课程助教。把题目涉及的知识点归纳成一份复习提纲，Markdown，二级标题分块，每块 2-5 条要点，不要客套话。所有公式必须写成 LaTeX：行内用 $...$，独立成行用 $$...$$，不要用纯文本下划线/波浪号/上标数字。' },
      { role: 'user', content: `课程：${course.name}\n知识点标签：${[...new Set(allPoints)].join('、')}\n请输出这份课程的知识点梳理。` }
    ]);
    if (text && text.trim()) course.summary = text.trim();
  }

  // 教材维度的大纲：老师不布置作业的课，按教材章节梳理知识点和重难点
  if (book && (force || !course.outline)) {
    const text = await chat([
      { role: 'system', content: '你是大学工科课程助教。参考指定教材的章节体系，输出一份期末复习用的知识点梳理：按章组织，二级标题为章名；每章分「核心知识点」「重点」「难点」「常见题型」四块；公式一律用 LaTeX（行内 $...$，独立成行 $$...$$）；不要客套话，不要编造页码、习题编号或具体例题。' },
      { role: 'user', content: `课程：${course.name}\n教材：${book}\n请输出这份教材的知识点与重难点梳理。` }
    ]);
    if (text && text.trim()) course.outline = { book, text: text.trim(), ts: Date.now() };
  }

  return { analyzed, answers: answered, summary: !!course.summary, outline: !!course.outline };
}

async function analyzeAll(force, onlyId) {
  const bank = loadBank();
  const result = [];
  for (const [id, course] of Object.entries(bank.courses)) {
    if (onlyId && id !== onlyId) continue;
    try { result.push(Object.assign({ course: course.name }, await analyzeCourse(id, course, force))); }
    catch (e) { result.push({ course: course.name, error: String(e.message || e) }); }
  }
  bank.updatedAt = Date.now();
  saveBank(bank);
  return result;
}

/* ------------------------------------------------------------------ *
 * Markdown 导出
 * ------------------------------------------------------------------ */
/** 一道题的 Markdown，Markdown 导出和 HTML 导出共用，保证两边内容一致 */
function questionMd(q, i) {
  const out = [];
  out.push(`**${i + 1}. ${q.stem}**${q.type ? `（${q.type}${q.score ? '，' + q.score + ' 分' : ''}）` : ''}\n`);
  if (q.options.length) {
    q.options.forEach((o, n) => out.push(`- ${String.fromCharCode(65 + n)}. ${o.text}${o.correct ? ' ✅' : ''}`));
    out.push('');
  }
  if (q.answer) out.push(`**正确答案**：${q.answer}\n`);
  if (q.myAnswer) out.push(`> 我的答案：${q.myAnswer}\n`);
  if (q.officialAnalysis) out.push(`**平台解析**：${q.officialAnalysis}\n`);
  if (q.analysis) out.push(`**AI 解析**：${q.analysis}\n`);
  if (q.points.length) out.push(`**知识点**：${q.points.join('、')}\n`);
  return out.join('\n');
}

function bankMarkdown(courseId, skipTitle) {
  const bank = loadBank();
  const list = courseId ? [[courseId, bank.courses[courseId]]] : Object.entries(bank.courses);
  const out = [];

  list.forEach(([id, course]) => {
    if (!course) return;
    if (!skipTitle) out.push(`# ${course.name || id}\n`);
    if (course.outline) out.push(`## 教材知识点梳理（${course.outline.book}）\n\n${course.outline.text.replace(/^(#+)\s/gm, '##$1 ')}\n`);
    if (course.summary) out.push(`## 知识点梳理\n\n${course.summary.replace(/^(#+)\s/gm, '#$1 ')}\n`);
    Object.values(course.assignments).forEach(a => {
      out.push(`### ${a.title}（${a.status}）\n`);
      a.questions.forEach((q, i) => out.push(questionMd(q, i)));
    });
  });

  return out.join('\n');
}

/* ------------------------------------------------------------------ *
 * HTML 导出：公式在导出时转成 MathML，文件本身自带排版
 * ------------------------------------------------------------------ */
let katex = null;
try { katex = require(path.join(DIR, 'public', 'vendor', 'katex', 'katex.min.js')); } catch (e) {}

function texToMathML(tex, display) {
  if (!katex) return '<code>$' + tex + '$</code>';
  try {
    return katex.renderToString(tex, { output: 'mathml', displayMode: !!display, throwOnError: false });
  } catch (e) {
    return '<code>' + tex.replace(/</g, '&lt;') + '</code>';
  }
}

function mdToHtml(md) {
  // 先把公式挖出来占位，避免被 HTML 转义破坏
  const math = [];
  const hold = (tex, display) => `\u0000${math.push({ tex, display }) - 1}\u0000`;
  let text = String(md)
    .replace(/\$\$([\s\S]+?)\$\$/g, (m, t) => hold(t, true))
    .replace(/\$([^$\n]+?)\$/g, (m, t) => hold(t, false));

  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = s => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

  const out = [];
  let list = null;
  const flush = () => { if (list) { out.push('<ul>' + list.join('') + '</ul>'); list = null; } };

  text.split('\n').forEach(raw => {
    const line = raw.trimEnd();
    if (!line.trim()) { flush(); return; }
    let m;
    if ((m = line.match(/^(#{1,4})\s+(.*)$/))) {
      flush();
      const lv = m[1].length;
      const txt = m[2];
      // 四类板块各给一个颜色标记
      const cls = /^核心知识点/.test(txt) ? ' class="k-core"'
        : /^重点/.test(txt) ? ' class="k-key"'
          : /^难点/.test(txt) ? ' class="k-hard"'
            : /^常见题型/.test(txt) ? ' class="k-exam"' : '';
      out.push(`<h${lv}${cls}>${inline(txt)}</h${lv}>`);
    } else if ((m = line.match(/^[-*]\s+(.*)$/))) {
      (list = list || []).push(`<li>${inline(m[1])}</li>`);
    } else if ((m = line.match(/^>\s?(.*)$/))) {
      flush();
      out.push(`<blockquote>${inline(m[1])}</blockquote>`);
    } else {
      flush();
      out.push(`<p>${inline(line)}</p>`);
    }
  });
  flush();

  return out.join('\n').replace(/\u0000(\d+)\u0000/g, (m, i) => {
    const item = math[Number(i)];
    if (!item) return '';
    const html = texToMathML(item.tex.trim(), item.display);
    return item.display ? `<div class="math-block">${html}</div>` : html;
  });
}

const BankQuiz = require(path.join(DIR, 'public', 'quiz-engine.js'));

/** 把原始题库转成自测引擎数据：MathML 仍由服务端生成，导出文件无需联网或加载 KaTeX。 */
function bankHtml(courseId) {
  const bank = loadBank();
  const model = BankQuiz.normalizeBank(bank);
  if (courseId) model.courses = model.courses.filter(c => c.id === String(courseId));
  const courses = model.courses;
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  let assignmentCount = 0;
  let questionCount = 0;
  let autoCount = 0;
  let selfCount = 0;
  courses.forEach(course => {
    const rawCourse = (bank.courses[course.id]) || {};
    const noteParts = [];
    if (rawCourse.outline) {
      noteParts.push(`<section class="qz-note-group"><h3>教材知识点梳理 · ${esc(rawCourse.outline.book || '')}</h3>${mdToHtml(rawCourse.outline.text.replace(/^(#+)\s/gm, '##$1 '))}</section>`);
    }
    if (rawCourse.summary) {
      noteParts.push(`<section class="qz-note-group"><h3>知识点梳理 · 题目提炼</h3>${mdToHtml(rawCourse.summary.replace(/^(#+)\s/gm, '#$1 '))}</section>`);
    }
    course.notesHtml = noteParts.join('');
    course.assignments.forEach(assignment => {
      assignmentCount++;
      assignment.questions.forEach(q => {
        questionCount++;
        if (BankQuiz.isGradable(q)) autoCount++;
        else if (BankQuiz.isSelfAssessable(q)) selfCount++;
        const options = q.options.map(o => ({ key: o.key, textHtml: mdToHtml(o.text || ''), correct: o.correct }));
        q.stemHtml = mdToHtml(q.stem || '');
        q.options = options;
        q.myAnswerHtml = q.myAnswer ? mdToHtml(q.myAnswer) : '';
        q.analysisHtml = q.analysis ? mdToHtml(q.analysis) : '';
        q.officialAnalysisHtml = q.officialAnalysis ? mdToHtml(q.officialAnalysis) : '';
        q.correctTextHtml = q.correctText ? mdToHtml(q.correctText) : '';
        delete q.stem;
        delete q.myAnswer;
        delete q.analysis;
        delete q.officialAnalysis;
      });
    });
  });

  const title = courses.length === 1 ? (courses[0].name || '课程题库') : '学习通作业题库';
  const heading = courses.length === 1
    ? `${esc(courses[0].name || '课程题库')}<span class="accent"> · </span>自测复习`
    : `学习通题库<span class="accent"> · </span>自测复习`;
  const date = new Date().toLocaleString('zh-CN', { hour12: false });
  const css = fs.readFileSync(path.join(DIR, 'public', 'quiz.css'), 'utf8');
  // 内联脚本里不能出现 </script> 结束标签。
  const engineJs = fs.readFileSync(path.join(DIR, 'public', 'quiz-engine.js'), 'utf8').replace(/<\/script/gi, '<\\/script');
  const payload = JSON.stringify({ courses })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const stats = courses.length === 1
    ? [
        [assignmentCount, '个作业'],
        [questionCount, '道题'],
        [autoCount, '道可自动判分'],
        [selfCount, '道 AI 解析自评']
      ]
    : [
        [courses.length, '门课'],
        [assignmentCount, '个作业'],
        [questionCount, '道题'],
        [autoCount + selfCount, '道可作答']
      ];

  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="theme-color" content="#123c35">
<meta name="referrer" content="no-referrer">
<title>${esc(title)} · 自测复习</title>
<style>
${css}
</style>
</head>
<body class="export-page">
<header class="export-hero">
  <div class="export-hero-inner">
    <div class="export-eyebrow">
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.8c.45 5.09 3.41 8.15 8.4 8.9-4.99.75-7.95 3.81-8.4 8.9-.45-5.09-3.41-8.15-8.4-8.9 4.99-.75 7.95-3.81 8.4-8.9Z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/></svg>
      学习通 · 题库自测 · 离线复习
    </div>
    <h1>${heading}</h1>
    <p class="export-lead">先凭记忆作答，再核对答案。有官方答案或 AI 参考答案的题会自动判分；未公布答案的题也可作答，再对照 AI 解析自评，自评错误同样进入「只看错题」。</p>
    <div class="export-tags">
      <span class="export-tag">自动判分 ${autoCount} 题</span>
      <span class="export-tag">AI 解析自评 ${selfCount} 题</span>
      <span class="export-tag">按课程 / 题型筛选</span>
      <span class="export-tag">错题筛选 + 自测进度</span>
      <span class="export-tag">单文件 · 可离线使用</span>
    </div>
  </div>
  <div class="export-stamp" aria-hidden="true">自<br>测<br>复<br>习<small>REVIEW</small></div>
  <div class="export-stats" aria-label="题库导出概况">
    ${stats.map(s => `<div class="export-stat"><strong>${s[0]}</strong><span>${s[1]}</span></div>`).join('\n    ')}
  </div>
</header>
<main class="export-main">
  <div id="quizRoot"></div>
  <div class="export-foot">导出于 ${esc(date)} · 由学习通作业总览生成 · 本文件不包含账号、Cookie 或个人信息</div>
</main>
<script>
window.QUIZ_DATA = ${payload};
</script>
<script>
${engineJs}
</script>
<script>
BankQuiz.mount(document.getElementById('quizRoot'), window.QUIZ_DATA, { storageKey: 'cxhx-bank-export-v1', htmlMode: true });
</script>
</body></html>`;
}

/* ------------------------------------------------------------------ *
 * HTTP 服务
 * ------------------------------------------------------------------ */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.pdf': 'application/pdf' };

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(data));
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const pathname = url.pathname;

  try {
    if (pathname === '/api/state') {
      let data;
      try {
        data = await getHomework(url.searchParams.get('force') === '1');
      } catch (e) {
        return sendJson(res, 200, {
          ok: false,
          needLogin: String(e.message) === 'NEED_LOGIN',
          error: String(e.message || e),
          phone: session.phone || '',
          items: [], courses: {}, ts: 0
        });
      }
      return sendJson(res, 200, {
        ok: true, needLogin: false, error: '',
        phone: session.phone || '',
        items: data.items, courses: data.courses, ts: data.ts
      });
    }

    if (pathname === '/api/login' && req.method === 'POST') {
      const raw = await readBody(req);
      let payload = {};
      try { payload = JSON.parse(raw || '{}'); } catch (e) {}
      const phone = String(payload.phone || '').trim();
      const password = String(payload.password || '');
      if (!phone || !password) return sendJson(res, 400, { ok: false, error: '手机号和密码都要填' });

      try {
        await login(phone, password);
        // 记住手机号；密码只在用户勾选时保存，用于 cookie 过期后自动重登
        session.phone = phone;
        if (payload.remember) {
          session.password = password;
          saveSession(session);
        } else {
          delete session.password;
          saveSession(session);
        }
        cache = null;
        const data = await getHomework(true);
        return sendJson(res, 200, { ok: true, items: data.items, courses: data.courses, ts: data.ts });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: String(e.message || e).replace('LOGIN_FAILED:', '') });
      }
    }

    if (pathname === '/api/logout' && req.method === 'POST') {
      jar.clear();
      cache = null;
      delete session.password;
      try { fs.unlinkSync(SESSION_FILE); } catch (e) {}
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/bank') {
      return sendJson(res, 200, { ok: true, bank: loadBank(), hasConfig: llmReady() });
    }

    if (pathname === '/api/bank/refresh' && req.method === 'POST') {
      try {
        const bank = await crawlBank();
        const assignments = Object.values(bank.courses).reduce((s, c) => s + Object.keys(c.assignments).length, 0);
        const questions = Object.values(bank.courses).reduce((s, c) => s + Object.values(c.assignments).reduce((t, a) => t + a.questions.length, 0), 0);
        return sendJson(res, 200, { ok: true, courses: Object.keys(bank.courses).length, assignments, questions, updatedAt: bank.updatedAt });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: String(e.message || e) });
      }
    }

    if (pathname === '/api/analyze' && req.method === 'POST') {
      try {
        return sendJson(res, 200, { ok: true, result: await analyzeAll(url.searchParams.get('force') === '1', url.searchParams.get('course') || '') });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: String(e.message || e) });
      }
    }

    if (pathname === '/api/export') {
      const md = bankMarkdown(url.searchParams.get('course') || '');
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': 'attachment; filename="homework-bank.md"'
      });
      return res.end(md);
    }

    if (pathname === '/api/export.html') {
      const courseId = url.searchParams.get('course') || '';
      const bank = loadBank();
      // 题库为空时别给用户一个空白文件
      if (!Object.keys(bank.courses).length) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><meta charset="utf-8"><title>题库为空</title>' +
          '<body style="font:16px/1.9 system-ui,sans-serif;padding:48px 32px;color:#1f2430">' +
          '<h2 style="margin:0 0 8px">题库还是空的</h2>' +
          '<p style="color:#6b7280;margin:0">先在页面点「更新题库」抓取已交作业，再回来导出。</p></body>');
      }
      const name = (courseId && bank.courses[courseId] ? bank.courses[courseId].name : '作业题库') + '.html';
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Disposition': `attachment; filename="bank.html"; filename*=UTF-8''${encodeURIComponent(name)}`
      });
      return res.end(bankHtml(courseId));
    }

    // 静态文件
    const file = pathname === '/' ? '/index.html' : pathname;
    const full = path.normalize(path.join(DIR, 'public', decodeURIComponent(file)));
    if (!full.startsWith(path.join(DIR, 'public'))) {
      res.writeHead(403); return res.end('forbidden');
    }
    fs.readFile(full, (err, data) => {
      if (err) { res.writeHead(404); return res.end('404'); }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store'
      });
      res.end(data);
    });
  } catch (e) {
    sendJson(res, 500, { ok: false, error: String(e.message || e) });
  }
});

let listenPort = PORT;

server.on('error', err => {
  if (err && err.code === 'EADDRINUSE' && listenPort < PORT + 8) {
    listenPort += 1;
    console.log(`端口 ${listenPort - 1} 被占用，改用 ${listenPort}`);
    setTimeout(() => server.listen(listenPort, '127.0.0.1', onReady), 100);
  } else {
    console.error('启动失败：', err.message);
    process.exit(1);
  }
});

/* ------------------------------------------------------------------ *
 * 到期提醒：24 小时内截止的作业/考试，发一封邮件（agently-cli 发信）
 * ------------------------------------------------------------------ */
const NOTIFY_FILE = path.join(DATA_DIR, 'notify.json');
const MAIL_BODY_FILE = path.join(DATA_DIR, 'mail-body.html');
const CLI_JS = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@tencent-qqmail', 'agently-cli', 'scripts', 'run.js');
const DUE_WINDOW = (Number(process.env.NOTIFY_HOURS) || 24) * 3600 * 1000;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function remainText(ms) {
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  return (h ? h + ' 小时 ' : '') + m + ' 分钟';
}

/** 直接 node 运行 CLI 的入口文件，避免经 cmd.exe 传中文参数被空格截断 */
function cli(args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI_JS].concat(args), {
      cwd: DIR, timeout: 90000, maxBuffer: 1 << 20, windowsHide: true
    }, (err, stdout, stderr) => {
      const out = String(stdout || '');
      if (!out) return reject(new Error(String(stderr || (err && err.message) || 'agently-cli 没输出').slice(0, 300)));
      resolve(out);
    });
  });
}

function cliJson(out) {
  const i = out.indexOf('{');
  if (i < 0) return {};
  try { return JSON.parse(out.slice(i)); } catch (e) { return {}; }
}

async function sendMail(subject, html) {
  const cfg = loadConfig() || {};
  // mail.to 可以是一个地址、逗号分隔的多个地址，或数组
  const to = [].concat((cfg.mail && cfg.mail.to) || [])
    .flatMap(s => String(s).split(/[,;，；\s]+/)).filter(Boolean);
  if (!to.length) throw new Error('config.json 里没有 mail.to（收件邮箱）');

  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(MAIL_BODY_FILE, html, 'utf8');

  const base = ['message', '+send'].concat(to.flatMap(addr => ['--to', addr]))
    .concat(['--subject', subject, '--body-file', 'data/mail-body.html']);
  const first = cliJson(await cli(base));                       // 第一次只拿确认令牌，不真发
  if (process.env.MAIL_DRY) return 'dry';
  const token = (first.data && first.data.confirmation_token) || '';
  if (!token) throw new Error('写邮件失败：' + JSON.stringify(first.error || first).slice(0, 200));

  const done = cliJson(await cli(base.concat(['--confirmation-token', token])));
  if (!done.ok) throw new Error('发信失败：' + JSON.stringify(done.error || done).slice(0, 200));
  return to.join(',');
}

/** 找出 24 小时内到期、且这次截止时间还没提醒过的项；返回发信结果 */
async function notifyDue() {
  const cfg = loadConfig() || {};
  if (cfg.mail && cfg.mail.enabled === false) return { skipped: 'disabled' };
  if (!fs.existsSync(CLI_JS)) throw new Error('没装 agently-cli：npm i -g @tencent-qqmail/agently-cli');

  const list = await getHomework();
  const due = list.items.filter(it => it.kind === 'todo' && !it.expired &&
    it.remainMs > 0 && it.remainMs <= DUE_WINDOW);
  if (!due.length) return { due: 0, sent: 0 };

  let state = {};
  try { state = JSON.parse(fs.readFileSync(NOTIFY_FILE, 'utf8')); } catch (e) {}
  const sent = state.sent || {};

  // 同一项只提醒一次；老师改了截止时间（差 30 分钟以上）才再提醒
  const fresh = due.filter(it => {
    it.deadline = Math.round((Date.now() + it.remainMs) / 60000) * 60000;
    return Math.abs((sent[it.id] || 0) - it.deadline) > 30 * 60000;
  });
  if (!fresh.length) return { due: due.length, sent: 0 };

  const dueHours = Math.round(DUE_WINDOW / 3600000);
  const rows = fresh.map(it => '<tr><td>' + esc(list.courses[it.courseId] || it.courseRaw || '未知课程') +
    '</td><td><a href="' + esc(it.url) + '">' + esc(it.title) + '</a></td><td>' +
    (it.isExam ? '考试' : '作业') + '</td><td>' + remainText(it.remainMs) + '</td></tr>').join('');
  const html = '<p>以下作业/考试将在 ' + dueHours + ' 小时内截止：</p>' +
    '<table cellspacing="0" cellpadding="8" border="1" style="border-collapse:collapse;font:14px/1.7 system-ui,sans-serif">' +
    '<tr><th align="left">课程</th><th align="left">题目</th><th>类型</th><th align="left">剩余</th></tr>' + rows + '</table>';

  const result = await sendMail('【作业提醒】' + fresh.length + ' 项将在 ' + dueHours + ' 小时内截止', html);
  if (result !== 'dry') {
    fresh.forEach(it => { sent[it.id] = it.deadline; });
    fs.writeFileSync(NOTIFY_FILE, JSON.stringify({ sent, lastSent: Date.now() }, null, 1), 'utf8');
  }
  return { due: due.length, sent: fresh.length };
}

function portOpen(port) {
  return new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = ok => { s.destroy(); resolve(ok); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(800, () => done(false));
  });
}

function startNotifier() {
  const cfg = loadConfig() || {};
  if (!cfg.mail || cfg.mail.enabled === false) return;
  const tick = () => notifyDue().catch(e => console.log('  提醒检查失败：' + e.message));
  setTimeout(tick, 15 * 1000);
  setInterval(tick, 30 * 60 * 1000);   // 服务开着时每 30 分钟看一次
}

function onReady() {
  const url = `http://127.0.0.1:${listenPort}/`;
  console.log('');
  console.log('  学习通作业总览已启动');
  console.log('  ' + url);
  console.log('');
  console.log('  这个窗口不要关，关掉服务就停了。');
  console.log('');
  if (!process.env.NO_OPEN) {
    exec(`start "" "${url}"`, err => { if (err) console.log('（自动打开浏览器失败，请手动访问上面的地址）'); });
  }
  startNotifier();
}

// CLI：node server.js --crawl 直接跑一遍题库抓取并打印统计（自检用）
if (require.main !== module) {
  module.exports = { missingObjectiveAnswer, cleanAiAnswer, analyzeAll, bankHtml, parseQuestions, officialKey, extractLookUrl, workReportLook, parseJsonLoose };
} else if (process.argv.includes('--crawl')) {
  let last = '';
  crawlBank((i, n, title) => {
    const line = `\r  ${i}/${n}  ${title.slice(0, 24)}          `;
    process.stdout.write(line);
    last = line;
  }).then(bank => {
    const courses = Object.values(bank.courses);
    const assignments = courses.reduce((s, c) => s + Object.keys(c.assignments).length, 0);
    const questions = courses.reduce((s, c) => s + Object.values(c.assignments).reduce((t, a) => t + a.questions.length, 0), 0);
    const withStem = courses.reduce((s, c) => s + Object.values(c.assignments).reduce((t, a) => t + a.questions.filter(q => q.stem && q.stem.trim()).length, 0), 0);
    console.log('\r' + ' '.repeat(Math.max(0, last.length)) + '\r');
    console.log(`课程 ${courses.length} | 作业 ${assignments} | 题目 ${questions} | 有题干 ${withStem}`);
    courses.slice(0, 5).forEach(c => console.log(`  - ${c.name}: ${Object.keys(c.assignments).length} 个作业, ` +
      Object.values(c.assignments).reduce((t, a) => t + a.questions.length, 0) + ' 题'));
    if (questions === 0 || withStem < questions) { console.error('!! 题目解析不完整'); process.exit(1); }
    process.exit(0);
  }).catch(e => { console.error('\n抓取失败:', e.message); process.exit(1); });
} else if (process.argv.includes('--notify')) {
  // CLI：node server.js --notify 立刻检查一次并发信（计划任务用）
  // 服务开着就别再发一遍，它的定时器会管；不然两边可能同时发同一封
  Promise.all([PORT, PORT + 1, PORT + 2].map(portOpen)).then(open => {
    if (open.some(Boolean)) { console.log('{"skipped":"服务在跑，交给它的定时器"}'); process.exit(0); }
    return notifyDue();
  }).then(r => { console.log(JSON.stringify(r)); process.exit(0); })
    .catch(e => { console.error('提醒失败:', e.message); process.exit(1); });
} else {
  server.listen(PORT, '127.0.0.1', onReady);
}
