/*
 * 题库自测引擎：网页题库与离线 HTML 共用一套交互。
 * 只依赖浏览器 DOM；normalizeBank/gradeQuestion 也可在 Node 中直接做数据校验。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BankQuiz = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var DEFAULT_STORAGE_KEY = 'cxhx-bank-quiz-v1';
  var TYPE_ORDER = ['单选题', '多选题', '判断题', '填空题', '名词解释', '简答题', '分析简答题', '计算题', '论述题', '其它'];

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function clean(value) { return String(value == null ? '' : value).trim(); }
  function normalize(value) { return String(value == null ? '' : value).toLowerCase().replace(/\s+/g, ''); }
  function has(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }
  function letterAt(index) { return String.fromCharCode(65 + index); }
  function keysFromAnswer(value, options) {
    var raw = String(value == null ? '' : value).toUpperCase().replace(/[^A-F]/g, '');
    var keys = [];
    raw.split('').forEach(function (key) {
      if (keys.indexOf(key) < 0 && options.some(function (o) { return o.key === key; })) keys.push(key);
    });
    return keys;
  }
  function referenceKeys(q) {
    if (!q || q.kind === 'recall') return [];
    if (q.correctKeys && q.correctKeys.length) return q.correctKeys;
    return q.aiKeys || [];
  }
  /** official：平台答案；ai：平台未公布时的 AI 参考答案；self：只能对照解析自评。 */
  function answerSource(q) {
    if (!q || q.kind === 'recall') return '';
    if (q.correctKeys && q.correctKeys.length) return 'official';
    if (q.aiKeys && q.aiKeys.length) return 'ai';
    return q.options && q.options.length ? 'self' : '';
  }
  function isGradable(q) {
    var source = answerSource(q);
    return source === 'official' || source === 'ai';
  }
  function isSelfAssessable(q) { return answerSource(q) === 'self'; }

  function typeTone(type) {
    var t = String(type || '');
    if (t.indexOf('多选') >= 0) return 'multi';
    if (t.indexOf('单选') >= 0) return 'single';
    if (t.indexOf('判断') >= 0) return 'judge';
    if (t.indexOf('填空') >= 0) return 'fill';
    if (t.indexOf('计算') >= 0) return 'calc';
    if (t.indexOf('名词') >= 0) return 'noun';
    if (t.indexOf('论述') >= 0) return 'discuss';
    if (t.indexOf('简答') >= 0) return 'essay';
    return 'other';
  }

  function judgeText(value) {
    var v = clean(value);
    if (v === '对' || v === '正确' || v === '√' || /^true$/i.test(v) || v === '1') return '对';
    if (v === '错' || v === '错误' || v === '×' || /^false$/i.test(v) || v === '0') return '错';
    return '';
  }

  function normalizeQuestion(raw, context) {
    var type = clean(raw.type) || '未分类';
    var options = (raw.options || []).map(function (o, i) {
      return { key: letterAt(i), text: String(o.text == null ? '' : o.text), correct: o.correct === true };
    });
    var correctKeys = options.filter(function (o) { return o.correct; }).map(function (o) { return o.key; });
    var rawAnswer = clean(raw.answer);

    // 少数只有文字答案、没有选项标记的记录，若能无歧义地映射到选项字母，也可自动判分。
    if (!correctKeys.length && options.length && /^[A-F]+$/i.test(rawAnswer)) {
      var letters = rawAnswer.toUpperCase().split('');
      var uniqueLetters = letters.every(function (x, i) { return letters.indexOf(x) === i && options.some(function (o) { return o.key === x; }); });
      if (uniqueLetters) correctKeys = letters;
    }

    var kind = 'recall';
    var aiKeys = [];
    if (type.indexOf('判断') >= 0) {
      // 判断题永远给「对 / 错」两个可选项；有没有标准答案只决定能否自动判分。
      var markedCorrect = options.filter(function (o) { return o.correct; })[0];
      var judgment = markedCorrect ? judgeText(markedCorrect.text) : '';
      if (!judgment) judgment = judgeText(rawAnswer);
      kind = 'judge';
      correctKeys = judgment ? [judgment] : [];
      if (!correctKeys.length) {
        var aiJudgment = judgeText(raw.aiAnswer);
        aiKeys = aiJudgment ? [aiJudgment] : [];
      }
      options = [
        { key: '对', text: '对', correct: judgment === '对' },
        { key: '错', text: '错', correct: judgment === '错' }
      ];
    } else if (options.length && (correctKeys.length || /单选|多选/.test(type))) {
      kind = type.indexOf('多选') >= 0 || (type.indexOf('单选') < 0 && correctKeys.length > 1) ? 'multi' : 'single';
      // 平台未公布答案时，仍按客观题提供作答；有 AI 参考答案就自动判分，没有就自评。
      if (!correctKeys.length) {
        aiKeys = keysFromAnswer(raw.aiAnswer, options);
        if (kind === 'single' && aiKeys.length !== 1) aiKeys = [];
        if (kind === 'multi') aiKeys.sort();
      }
    }

    var stem = String(raw.stem == null ? '' : raw.stem);
    var myAnswer = clean(raw.myAnswer);
    var analysis = clean(raw.analysis);
    var officialAnalysis = clean(raw.officialAnalysis);
    var tags = Array.isArray(raw.points) ? raw.points.map(function (p) { return clean(p); }).filter(Boolean) : [];
    var label = type;
    var o = {
      id: '',
      qid: clean(raw.qid),
      no: context.no,
      typeLabel: label,
      typeTone: typeTone(label),
      kind: kind,
      score: clean(raw.score),
      stem: stem,
      options: options,
      correctKeys: kind === 'recall' ? [] : correctKeys,
      aiKeys: kind === 'recall' ? [] : aiKeys,
      correctText: kind === 'recall' ? rawAnswer : '',
      myAnswer: myAnswer,
      analysis: analysis,
      officialAnalysis: officialAnalysis,
      tags: tags
    };
    o.searchText = [label, stem, myAnswer, analysis, officialAnalysis, tags.join(' '), rawAnswer, raw.aiAnswer]
      .concat(options.map(function (x) { return x.key + ' ' + x.text; })).join(' ');
    return o;
  }

  /** 把 /api/bank 的原始结构整理为自测引擎使用的稳定结构。 */
  function normalizeBank(bank) {
    var courses = [];
    var usedIds = new Set();
    var rawCourses = (bank && bank.courses) || {};
    Object.keys(rawCourses).forEach(function (cid) {
      var rawCourse = rawCourses[cid] || {};
      var course = { id: String(cid), name: clean(rawCourse.name) || String(cid), assignments: [] };
      var rawAssignments = rawCourse.assignments || {};
      Object.keys(rawAssignments).forEach(function (aid) {
        var rawAsg = rawAssignments[aid] || {};
        var assignment = { id: String(aid), title: clean(rawAsg.title) || ('作业 ' + aid), status: clean(rawAsg.status), questions: [] };
        (rawAsg.questions || []).forEach(function (rawQ, index) {
          var q = normalizeQuestion(rawQ || {}, { no: index + 1 });
          var base = course.id + '|' + assignment.id + '|' + (q.qid || ('#' + index));
          var qid = base;
          if (usedIds.has(qid)) qid = base + '|' + index;
          usedIds.add(qid);
          q.id = qid;
          assignment.questions.push(q);
        });
        course.assignments.push(assignment);
      });
      courses.push(course);
    });
    return { courses: courses };
  }

  /** 官方答案优先；平台未公布时按 AI 参考答案判分。两者都没有则返回 null。 */
  function gradeQuestion(q, selected) {
    var keys = referenceKeys(q);
    if (!keys.length) return null;
    var a = Array.from(new Set(selected || [])).sort();
    var b = Array.from(new Set(keys)).sort();
    return a.length === b.length && a.every(function (v, i) { return v === b[i]; });
  }

  function mount(root, dataset, options) {
    if (!root) throw new Error('缺少自测挂载节点');
    options = options || {};
    var ctx = {
      htmlMode: !!options.htmlMode,
      typeset: typeof options.typeset === 'function' ? options.typeset : null
    };
    var storageKey = options.storageKey || DEFAULT_STORAGE_KEY;
    var courses = (dataset && dataset.courses) || [];
    var allQuestions = [];
    courses.forEach(function (course) {
      course.assignments.forEach(function (assignment) {
        assignment.questions.forEach(function (q) {
          q._courseId = course.id;
          q._assignmentId = assignment.id;
          q._hay = normalize(q.searchText || '');
          allQuestions.push(q);
        });
      });
    });
    var byId = new Map(allQuestions.map(function (q) { return [q.id, q]; }));
    var courseIds = new Set(courses.map(function (c) { return c.id; }));

    var state = {
      answers: {},
      viewed: {},
      draft: {},
      selfGrades: {},
      courseId: options.courseId && courseIds.has(String(options.courseId)) ? String(options.courseId) : 'all',
      qtype: 'all',
      query: clean(options.query),
      wrongOnly: false,
      revealAll: false
    };

    try {
      var saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
      if (saved && typeof saved === 'object') {
        Object.keys(saved.answers || {}).forEach(function (id) {
          var q = byId.get(id);
          var value = saved.answers[id];
          if (!q || q.kind === 'recall' || !Array.isArray(value) || !value.length) return;
          var validKeys = value.every(function (key, i) {
            return value.indexOf(key) === i && q.options.some(function (o) { return o.key === key; });
          });
          if (!validKeys) return;
          if ((q.kind === 'single' || q.kind === 'judge') && value.length !== 1) return;
          state.answers[id] = value.slice().sort();
        });
        Object.keys(saved.viewed || {}).forEach(function (id) {
          var q = byId.get(id);
          if (q && !isGradable(q) && saved.viewed[id]) state.viewed[id] = true;
        });
        Object.keys(saved.selfGrades || {}).forEach(function (id) {
          var q = byId.get(id);
          var source = answerSource(q);
          if (q && (source === 'self' || source === 'ai') && typeof saved.selfGrades[id] === 'boolean') {
            state.selfGrades[id] = saved.selfGrades[id];
          }
        });
      }
    } catch (e) { /* 本地存储不可用时仍可正常自测 */ }

    function persist() {
      try { localStorage.setItem(storageKey, JSON.stringify({ answers: state.answers, viewed: state.viewed, selfGrades: state.selfGrades })); }
      catch (e) { /* 忽略隐私模式或存储空间限制 */ }
    }
    function emitFilter() {
      if (typeof options.onFilter === 'function') {
        options.onFilter({ courseId: state.courseId === 'all' ? '' : state.courseId, qtype: state.qtype, query: state.query });
      }
    }

    var typeCounts = {};
    allQuestions.forEach(function (q) { typeCounts[q.typeLabel] = (typeCounts[q.typeLabel] || 0) + 1; });
    var types = Object.keys(typeCounts).sort(function (a, b) {
      var ia = TYPE_ORDER.indexOf(a), ib = TYPE_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b, 'zh-CN');
    });
    var typeButtons = types.map(function (t) {
      return `<button type="button" class="qz-chip" data-qtype="${esc(t)}" aria-pressed="false">${esc(t)} <span class="qz-count">${typeCounts[t]}</span></button>`;
    }).join('');
    var courseOptions = `<option value="all">全部课程（${allQuestions.length} 道题）</option>` + courses.map(function (c) {
      var n = c.assignments.reduce(function (sum, a) { return sum + a.questions.length; }, 0);
      return `<option value="${esc(c.id)}">${esc(c.name)}（${n} 道题）</option>`;
    }).join('');

    root.classList.add('qz-app');
    root.innerHTML =
      `<div class="qz-toolbar" role="search" aria-label="题库自测筛选与操作">
        <div class="qz-toolbar-inner">
          <div class="qz-filters">
            ${courses.length > 1 ? `<div class="qz-filter-row qz-course-row"><label class="qz-filter-label" for="qzCourseSelect">课程</label><select class="qz-select" id="qzCourseSelect" data-role="course" aria-label="按课程筛选">${courseOptions}</select></div>` : ''}
            <div class="qz-filter-row" role="group" aria-label="按题型筛选">
              <span class="qz-filter-label">题型</span>
              <button type="button" class="qz-chip" data-qtype="all" aria-pressed="true">全部 <span class="qz-count">${allQuestions.length}</span></button>
              ${typeButtons}
              <button type="button" class="qz-chip qz-wrong-chip" data-action="wrong-only" aria-pressed="false">只看错题 <span class="qz-count" data-role="wrong-count">0</span></button>
            </div>
          </div>
          <div class="qz-tools">
            <div class="qz-search">
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="11" cy="11" r="6.6" stroke="currentColor" stroke-width="1.8"/><path d="m16 16 4.4 4.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
              <input type="search" data-role="search" placeholder="搜题干、选项、解析…" aria-label="搜索题目、解析、知识点" autocomplete="off" spellcheck="false" value="${esc(state.query)}">
              <button type="button" class="qz-clear-search" data-role="clear-search" data-action="clear-search" aria-label="清空搜索" hidden>×</button>
            </div>
            <button type="button" class="qz-action qz-primary" data-action="reveal-all" aria-pressed="false">
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2.7 12s3.5-6.1 9.3-6.1 9.3 6.1 9.3 6.1-3.5 6.1-9.3 6.1S2.7 12 2.7 12Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.6" stroke="currentColor" stroke-width="1.7"/></svg>
              <span data-role="reveal-label">显示全部答案</span>
            </button>
            <button type="button" class="qz-action qz-quiet" data-action="reset" aria-label="重置当前范围内的练习记录">
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4.5 11.2A7.7 7.7 0 1 1 6.9 17M4.5 5.8v5.4h5.3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
              重置练习
            </button>
          </div>
        </div>
      </div>
      <div class="qz-progress-card" data-role="progress" role="group" aria-label="可作答客观题自测进度">
        <div class="qz-progress-copy"><div class="qz-progress-kicker">可作答客观题 · 自测进度</div><div class="qz-progress-main">已评 <b data-role="answered">0</b> / <span data-role="eligible">0</span> 题</div></div>
        <div class="qz-progress-track" data-role="progress-track" role="progressbar" aria-label="可作答客观题已评比例" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0"><div class="qz-progress-fill" data-role="progress-fill"></div></div>
        <div class="qz-progress-side"><span class="qz-pending-stat">待自评 <strong data-role="pending">0</strong></span><span>正确 <strong data-role="correct">0</strong></span><span class="qz-wrong-stat">错误 <strong data-role="wrong">0</strong></span><span class="qz-accuracy">正确率 <strong data-role="accuracy">—</strong></span></div>
      </div>
      <div class="qz-list" data-role="list"></div>
      <div class="qz-empty" data-role="empty" hidden><div class="qz-empty-icon" aria-hidden="true">∅</div><h3>没有符合条件的题目</h3><p>换一个关键词，或者清空筛选条件再看看。</p><button type="button" class="qz-action qz-primary" data-action="clear-filters">清空当前范围筛选</button></div>
      <div class="qz-sr-only" data-role="live" aria-live="polite"></div>`;

    var ui = {};
    root.querySelectorAll('[data-role]').forEach(function (node) { ui[node.dataset.role] = node; });

    function rich(q, field) {
      if (ctx.htmlMode) return q[field + 'Html'] || '';
      return esc(q[field] || '').replace(/\n/g, '<br>');
    }
    function hasRich(q, field) {
      return ctx.htmlMode ? !!(q[field + 'Html'] || '').trim() : !!(q[field] || '').trim();
    }
    function optionTextHtml(o) {
      if (ctx.htmlMode) return o.textHtml || '';
      return esc(o.text).replace(/\n/g, '<br>');
    }
    function typeBadge(q) { return `<span class="qz-badge qz-badge-${esc(q.typeTone)}">${esc(q.typeLabel)}</span>`; }

    function basePool() {
      var needle = normalize(state.query);
      return allQuestions.filter(function (q) {
        if (state.courseId !== 'all' && q._courseId !== state.courseId) return false;
        if (state.qtype !== 'all' && q.typeLabel !== state.qtype) return false;
        if (needle && !q._hay.includes(needle)) return false;
        return true;
      });
    }
    function resultFor(q) {
      if (!has(state.answers, q.id)) return null;
      var source = answerSource(q);
      if (!source) return null;
      if (source === 'self') return has(state.selfGrades, q.id) ? state.selfGrades[q.id] : null;
      if (has(state.selfGrades, q.id)) return state.selfGrades[q.id];
      return gradeQuestion(q, state.answers[q.id]);
    }
    function feedbackFor(q) {
      var source = answerSource(q);
      var result = resultFor(q);
      if (result === null) return '已记录答案。请展开原提交与 AI 解析，自评是否答对。';
      if (has(state.selfGrades, q.id) && (source === 'self' || source === 'ai')) {
        return result ? '已自评为答对，计为掌握。' : '已自评为答错，已计入「只看错题」。';
      }
      var keys = referenceKeys(q).join('、');
      if (source === 'ai') {
        return result ? '按 AI 参考答案判分：回答正确。' : `按 AI 参考答案判分：回答错误，AI 参考答案是 ${keys}。`;
      }
      return result ? '回答正确。' : `回答错误，正确答案是 ${keys}。`;
    }
    function isWrongAnswer(id) {
      var q = byId.get(id);
      return !!q && resultFor(q) === false;
    }
    function visibleAssignments(course) {
      var baseSet = new Set(basePool().filter(function (q) { return q._courseId === course.id; }).map(function (q) { return q.id; }));
      return course.assignments.map(function (a) {
        return { assignment: a, questions: a.questions.filter(function (q) {
          return baseSet.has(q.id) && (!state.wrongOnly || isWrongAnswer(q.id));
        }) };
      }).filter(function (x) { return x.questions.length; });
    }

    function optionsHTML(q, picked, answered, revealed) {
      var source = answerSource(q);
      var selfResult = has(state.selfGrades, q.id) ? state.selfGrades[q.id] : null;
      var autoKeys = source === 'official' || (source === 'ai' && selfResult === null);
      var keys = referenceKeys(q);
      return q.options.map(function (o) {
        var chosen = picked.indexOf(o.key) >= 0;
        var right = autoKeys && keys.indexOf(o.key) >= 0;
        var cls = ['qz-option'];
        if (revealed && right) cls.push('is-correct');
        if (autoKeys && answered && chosen && !right) cls.push('is-wrong');
        if (!autoKeys && answered && chosen && selfResult !== null) cls.push(selfResult ? 'is-correct' : 'is-wrong');
        if (chosen && cls.indexOf('is-correct') < 0 && cls.indexOf('is-wrong') < 0) cls.push('is-picked');
        var mark = q.kind === 'judge' ? (o.key === '对' ? '✓' : o.key === '错' ? '✕' : o.key) : o.key;
        return `<button type="button" class="${cls.join(' ')}" data-key="${esc(o.key)}" aria-pressed="${chosen}"${answered ? ' disabled' : ''}>` +
          `<span class="qz-option-key" aria-hidden="true">${esc(mark)}</span>` +
          `<span class="qz-option-text">${optionTextHtml(o)}</span>` +
          `<span class="qz-option-mark" aria-hidden="true"></span></button>`;
      }).join('');
    }

    function tagsHTML(tags) {
      if (!tags || !tags.length) return '';
      return `<div class="qz-tags">${tags.map(function (t) { return `<span class="qz-tag">${esc(t)}</span>`; }).join('')}</div>`;
    }
    function extraHTML(q) {
      var parts = '';
      if (hasRich(q, 'myAnswer')) parts += `<div class="qz-extra qz-original"><span class="qz-extra-label">原提交</span><div class="qz-extra-body">${rich(q, 'myAnswer')}</div></div>`;
      if (hasRich(q, 'officialAnalysis')) parts += `<div class="qz-extra qz-analysis"><span class="qz-extra-label">平台解析</span><div class="qz-extra-body">${rich(q, 'officialAnalysis')}</div></div>`;
      if (hasRich(q, 'analysis')) parts += `<div class="qz-extra qz-analysis"><span class="qz-extra-label">AI 解析</span><div class="qz-extra-body">${rich(q, 'analysis')}</div></div>`;
      var tags = tagsHTML(q.tags);
      return (parts || tags) ? `<div class="qz-answer-extra">${parts}${tags}</div>` : '';
    }

    function fullAnswerHTML(q) {
      if (q.kind === 'judge') return '';
      var keys = referenceKeys(q);
      var chosen = q.options.filter(function (o) { return keys.indexOf(o.key) >= 0; });
      if (q.kind === 'multi') {
        // 多选选项已在上方逐项标绿，这里只给字母组合，避免重复长公式。
        return '';
      }
      return chosen.length ? `<span class="qz-answer-full">${optionTextHtml(chosen[0])}</span>` : '';
    }

    function recallHTML(q) {
      var open = state.revealAll || !!state.viewed[q.id];
      var unkeyedObjective = answerSource(q) === 'self';
      var body = '';
      if (unkeyedObjective) body += '<div class="qz-ref-note">平台未公布这道题的标准答案。下面是原提交与 AI 解析，请对照后自评。</div>';
      if (q.correctText) body += `<div class="qz-ref-block"><div class="qz-ref-label">平台答案</div><div class="qz-ref-rich">${rich(q, 'correctText')}</div></div>`;
      if (hasRich(q, 'myAnswer')) body += `<div class="qz-ref-block"><div class="qz-ref-label">我的作答 · 原提交</div><div class="qz-ref-rich">${rich(q, 'myAnswer')}</div></div>`;
      if (hasRich(q, 'officialAnalysis')) body += `<div class="qz-ref-block"><div class="qz-ref-label">平台解析</div><div class="qz-ref-rich">${rich(q, 'officialAnalysis')}</div></div>`;
      if (hasRich(q, 'analysis')) body += `<div class="qz-ref-block"><div class="qz-ref-label">AI 解析</div><div class="qz-ref-rich">${rich(q, 'analysis')}</div></div>`;
      if (!body) body = '<div class="qz-ref-note">这道题目前没有可展开的答案或解析。</div>';
      body += tagsHTML(q.tags);
      var hint = unkeyedObjective ? '原提交与解析' : '先回忆，再展开';
      var summary = unkeyedObjective ? '查看原提交与 AI 解析' : '查看参考答案与解析';
      return `<details class="qz-ref-box" data-qid="${esc(q.id)}"${open ? ' open' : ''}>` +
        `<summary><span class="qz-ref-summary-main">${summary}</span><span class="qz-ref-hint">${hint}</span>` +
        `<svg class="qz-ref-chevron" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5 7.5 10 12.5 15 7.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></summary>` +
        `<div class="qz-ref-body">${body}</div></details>`;
    }

    function selfReviewHTML(q) {
      var grade = has(state.selfGrades, q.id) ? state.selfGrades[q.id] : null;
      var copy = answerSource(q) === 'ai'
        ? 'AI 判分仅供参考。若参考答案有误，可按解析改判：'
        : '看完原提交与 AI 解析，判断自己是否答对：';
      return `<div class="qz-self-review"><div class="qz-self-copy"><strong>对照解析自评</strong><span>${copy}</span></div>` +
        `<div class="qz-self-actions" role="group" aria-label="第 ${q.no} 题自评">` +
        `<button type="button" class="qz-self-btn${grade === true ? ' is-on' : ''}" data-action="self-grade" data-qid="${esc(q.id)}" data-value="1" aria-pressed="${grade === true}">答对了</button>` +
        `<button type="button" class="qz-self-btn qz-self-btn-wrong${grade === false ? ' is-on' : ''}" data-action="self-grade" data-qid="${esc(q.id)}" data-value="0" aria-pressed="${grade === false}">答错了</button>` +
        `</div><div class="qz-self-hint">答错会计入「只看错题」，再次点击已选项可取消自评。</div></div>`;
    }

    function questionHTML(q) {
      var answered = has(state.answers, q.id);
      var ans = answered ? state.answers[q.id] : null;
      var source = answerSource(q);
      var gradable = isGradable(q);
      var result = resultFor(q);
      var revealed = state.revealAll || (answered && gradable);
      var classes = ['qz-card'];
      if (answered && result === true) classes.push('is-correct');
      if (answered && result === false) classes.push('is-wrong');
      if (revealed && gradable) classes.push('is-revealed');
      if (q.kind === 'recall') classes.push('qz-card-recall');
      var flags = q.kind === 'recall' ? '<span class="qz-flag qz-flag-ref">参考答案可展开</span>' : '';
      if (source === 'ai') flags = '<span class="qz-flag qz-flag-ai">AI 判分 · 平台未公布答案</span>';
      if (source === 'self') flags = '<span class="qz-flag qz-flag-ref">AI 解析自评</span>';
      var body = '';
      if (q.kind === 'recall') {
        if (q.options.length) {
          body += `<div class="qz-options qz-options-static" aria-label="第 ${q.no} 题选项">` + q.options.map(function (o) {
            return `<div class="qz-option qz-option-static"><span class="qz-option-key" aria-hidden="true">${esc(o.key)}</span><span class="qz-option-text">${optionTextHtml(o)}</span></div>`;
          }).join('') + '</div>';
        }
        body += recallHTML(q);
      } else {
        var picked = (q.kind === 'multi' && !answered) ? (state.draft[q.id] || []) : (ans || []);
        body += `<div class="qz-options" role="group" aria-label="第 ${q.no} 题选项">${optionsHTML(q, picked, answered, revealed)}</div>`;
        if (q.kind === 'multi' && !answered) {
          body += `<div class="qz-multi-actions"><button type="button" class="qz-submit" data-action="submit-answer" data-qid="${esc(q.id)}"${picked.length ? '' : ' disabled'}>提交答案${picked.length ? '（已选 ' + picked.length + ' 项）' : ''}</button><span class="qz-multi-hint">多选题：全部选对才得分</span></div>`;
        }
        if (revealed && gradable) {
          var keys = referenceKeys(q);
          var tag = source === 'ai' ? 'AI 参考答案' : '官方答案';
          var status;
          if (source === 'ai' && has(state.selfGrades, q.id)) status = result ? '自评改判：答对了' : '自评改判：答错了';
          else if (!answered) status = source === 'ai' ? 'AI 参考答案' : '官方答案';
          else if (source === 'ai') status = result ? '按 AI 判分：回答正确' : '按 AI 判分：回答错误';
          else status = result ? '回答正确' : '回答错误';
          body += `<div class="qz-answer-panel" role="status"><div class="qz-answer-main"><span class="qz-answer-status">${status}</span><span class="qz-answer-content"><span class="qz-answer-tag">${tag}</span><strong>${esc(keys.join('、'))}</strong>${fullAnswerHTML(q)}</span></div>`;
          if (source === 'ai') body += '<div class="qz-answer-note">平台未公布官方答案；此处按 AI 解析给出的参考答案判分，仅供参考。</div>';
          body += `${extraHTML(q)}</div>`;
        }
        if (source === 'self') {
          if (answered) {
            body += recallHTML(q);
            body += selfReviewHTML(q);
          } else {
            body += '<div class="qz-self-lead">平台未公布标准答案，可照常作答；答完后对照 AI 解析自评。</div>';
            body += recallHTML(q);
          }
        } else if (source === 'ai' && answered) {
          body += selfReviewHTML(q);
        }
      }
      return `<article class="${classes.join(' ')}" data-qid="${esc(q.id)}" data-kind="${q.kind}" data-type="${esc(q.typeLabel)}">` +
        `<div class="qz-card-head"><div class="qz-card-meta"><span class="qz-num">第 ${q.no} 题</span>${typeBadge(q)}${q.score ? `<span class="qz-points">${esc(q.score)} 分</span>` : ''}</div><div class="qz-card-flags">${flags}</div></div>` +
        `<div class="qz-stem">${rich(q, 'stem')}</div>${body}</article>`;
    }

    function notesHTML(course) {
      if (!ctx.htmlMode || !course.notesHtml) return '';
      if (state.qtype !== 'all' || state.wrongOnly || normalize(state.query)) return '';
      return `<details class="qz-notes"><summary><span class="qz-notes-main">知识点梳理</span><span class="qz-notes-hint">教材梳理与题目提炼</span><svg class="qz-ref-chevron" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5 7.5 10 12.5 15 7.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></summary><div class="qz-notes-body">${course.notesHtml}</div></details>`;
    }

    function renderList() {
      var base = basePool();
      var html = '';
      var shown = 0;
      courses.forEach(function (course) {
        if (state.courseId !== 'all' && course.id !== state.courseId) return;
        var groups = visibleAssignments(course);
        if (!groups.length) return;
        var courseBase = base.filter(function (q) { return q._courseId === course.id; });
        var workCount = courseBase.filter(function (q) { return !!answerSource(q); }).length;
        var autoCount = courseBase.filter(isGradable).length;
        html += `<section class="qz-course" data-course-id="${esc(course.id)}"><header class="qz-course-head"><div class="qz-course-kicker">课程题库 · 自测</div><div class="qz-course-title-row"><h2>${esc(course.name)}</h2><span class="qz-course-meta">当前 ${courseBase.length} 道题 · ${workCount} 道可作答（${autoCount} 道自动判分）</span></div></header>${notesHTML(course)}`;
        groups.forEach(function (g) {
          html += `<section class="qz-assignment"><h3 class="qz-asg-title"><span class="qz-asg-dot" aria-hidden="true"></span>${esc(g.assignment.title)}${g.assignment.status ? `<span class="qz-asg-status">${esc(g.assignment.status)}</span>` : ''}</h3><div class="qz-cards">`;
          g.questions.forEach(function (q) { html += questionHTML(q); shown++; });
          html += '</div></section>';
        });
        html += '</section>';
      });
      ui.list.innerHTML = html;
      ui.empty.hidden = shown > 0;
      updateProgress();
      if (ctx.typeset) ctx.typeset(ui.list);
    }

    function updateProgress() {
      var pool = basePool();
      var eligible = pool.filter(function (q) { return !!answerSource(q); });
      var correct = 0, wrong = 0, pending = 0;
      eligible.forEach(function (q) {
        if (!has(state.answers, q.id)) return;
        var result = resultFor(q);
        if (result === null) pending++;
        else if (result) correct++;
        else wrong++;
      });
      var rated = correct + wrong;
      ui.progress.hidden = eligible.length === 0;
      ui.progress.setAttribute('aria-label', `可作答客观题自测进度：已评 ${rated} / ${eligible.length} 题，正确 ${correct} 题，错误 ${wrong} 题，待自评 ${pending} 题`);
      ui.answered.textContent = String(rated);
      ui.eligible.textContent = String(eligible.length);
      ui.pending.textContent = String(pending);
      ui.correct.textContent = String(correct);
      ui.wrong.textContent = String(wrong);
      ui.accuracy.textContent = rated ? Math.round(correct / rated * 100) + '%' : '—';
      ui['progress-fill'].style.width = eligible.length ? Math.round(rated / eligible.length * 100) + '%' : '0%';
      ui['progress-track'].setAttribute('aria-valuemax', String(eligible.length));
      ui['progress-track'].setAttribute('aria-valuenow', String(rated));
      ui['progress-track'].setAttribute('aria-valuetext', `已评 ${rated} / ${eligible.length} 题，待自评 ${pending} 题`);
      ui['wrong-count'].textContent = String(wrong);
    }

    function syncControls() {
      root.querySelectorAll('[data-qtype]').forEach(function (btn) { btn.setAttribute('aria-pressed', String(btn.dataset.qtype === state.qtype)); });
      var wrongChip = root.querySelector('[data-action="wrong-only"]');
      wrongChip.setAttribute('aria-pressed', String(state.wrongOnly));
      var revealBtn = root.querySelector('[data-action="reveal-all"]');
      revealBtn.setAttribute('aria-pressed', String(state.revealAll));
      root.querySelector('[data-role="reveal-label"]').textContent = state.revealAll ? '隐藏全部答案' : '显示全部答案';
      revealBtn.setAttribute('aria-label', state.revealAll ? '隐藏全部答案' : '显示全部答案');
      ui.search.value = state.query;
      ui['clear-search'].hidden = state.query.length === 0;
      if (ui.course) ui.course.value = state.courseId;
    }

    function findCard(id) {
      var cards = ui.list.querySelectorAll('.qz-card');
      for (var i = 0; i < cards.length; i++) if (cards[i].dataset.qid === id) return cards[i];
      return null;
    }
    function refreshCard(id) {
      var old = findCard(id);
      var q = byId.get(id);
      if (!old || !q) return;
      old.insertAdjacentHTML('afterend', questionHTML(q));
      var fresh = old.nextElementSibling;
      old.remove();
      if (fresh && ctx.typeset) ctx.typeset(fresh);
    }

    root.querySelectorAll('[data-qtype]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.qtype = btn.dataset.qtype;
        syncControls();
        emitFilter();
        renderList();
      });
    });
    if (ui.course) ui.course.addEventListener('change', function () {
      state.courseId = ui.course.value;
      syncControls();
      emitFilter();
      renderList();
    });
    ui.search.addEventListener('input', function () {
      state.query = ui.search.value;
      syncControls();
      emitFilter();
      renderList();
    });
    ui.search.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && ui.search.value) {
        state.query = '';
        syncControls();
        emitFilter();
        renderList();
      }
    });

    root.addEventListener('click', function (e) {
      var option = e.target.closest('.qz-option');
      if (option && !option.disabled && option.closest('.qz-card')) {
        var card = option.closest('.qz-card');
        var q = byId.get(card.dataset.qid);
        if (!q || q.kind === 'recall') return;
        if (has(state.answers, q.id)) return;
        var key = option.dataset.key;
        if (!q.options.some(function (o) { return o.key === key; })) return;
        if (q.kind === 'multi') {
          var draft = new Set(state.draft[q.id] || []);
          if (draft.has(key)) draft.delete(key); else draft.add(key);
          state.draft[q.id] = Array.from(draft).sort();
          refreshCard(q.id);
          return;
        }
        state.answers[q.id] = [key];
        if (answerSource(q) === 'self') state.viewed[q.id] = true;
        persist();
        ui.live.textContent = feedbackFor(q);
        refreshCard(q.id);
        updateProgress();
        return;
      }
      var actionEl = e.target.closest('[data-action]');
      if (!actionEl) return;
      var action = actionEl.dataset.action;
      if (action === 'wrong-only') {
        state.wrongOnly = !state.wrongOnly;
        syncControls();
        renderList();
      } else if (action === 'reveal-all') {
        state.revealAll = !state.revealAll;
        if (!state.revealAll) state.viewed = {};
        persist();
        syncControls();
        renderList();
      } else if (action === 'clear-search') {
        state.query = '';
        syncControls();
        emitFilter();
        renderList();
        ui.search.focus();
      } else if (action === 'clear-filters') {
        state.courseId = 'all';
        state.qtype = 'all';
        state.query = '';
        state.wrongOnly = false;
        syncControls();
        emitFilter();
        renderList();
      } else if (action === 'submit-answer') {
        var submitQ = byId.get(actionEl.dataset.qid);
        if (!submitQ || submitQ.kind !== 'multi' || has(state.answers, submitQ.id)) return;
        var picked = state.draft[submitQ.id] || [];
        if (!picked.length) return;
        state.answers[submitQ.id] = picked.slice().sort();
        delete state.draft[submitQ.id];
        if (answerSource(submitQ) === 'self') state.viewed[submitQ.id] = true;
        persist();
        ui.live.textContent = feedbackFor(submitQ);
        refreshCard(submitQ.id);
        updateProgress();
      } else if (action === 'self-grade') {
        var gradeQ = byId.get(actionEl.dataset.qid);
        var gradeSource = gradeQ ? answerSource(gradeQ) : '';
        if (!gradeQ || !has(state.answers, gradeQ.id) || (gradeSource !== 'self' && gradeSource !== 'ai')) return;
        var gradeValue = actionEl.dataset.value === '1';
        if (has(state.selfGrades, gradeQ.id) && state.selfGrades[gradeQ.id] === gradeValue) delete state.selfGrades[gradeQ.id];
        else state.selfGrades[gradeQ.id] = gradeValue;
        persist();
        if (state.wrongOnly) renderList();
        else { refreshCard(gradeQ.id); updateProgress(); }
        ui.live.textContent = has(state.selfGrades, gradeQ.id)
          ? (gradeValue ? '已自评为答对了，计为掌握。' : '已自评为答错了，已计入「只看错题」。')
          : (gradeSource === 'ai' ? '已取消改判，恢复 AI 自动判分。' : '已取消自评，等待自评。');
      } else if (action === 'reset') {
        var pool = basePool();
        var recorded = pool.filter(function (q) {
          return has(state.answers, q.id) || has(state.selfGrades, q.id);
        }).length;
        if (recorded > 0 && typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(`确定清空当前范围内已作答的 ${recorded} 道题记录吗？`)) return;
        pool.forEach(function (q) {
          delete state.answers[q.id]; delete state.viewed[q.id]; delete state.draft[q.id]; delete state.selfGrades[q.id];
        });
        state.wrongOnly = false;
        state.revealAll = false;
        persist();
        syncControls();
        renderList();
        ui.live.textContent = '当前范围的练习记录已重置。';
      }
    });

    root.addEventListener('toggle', function (e) {
      var d = e.target;
      if (!d || !d.matches || !d.matches('.qz-ref-box')) return;
      if (d.open) state.viewed[d.dataset.qid] = true; else delete state.viewed[d.dataset.qid];
      persist();
    }, true);

    var printSnapshot = null;
    function beforePrint() {
      if (state.revealAll) return;
      printSnapshot = { viewed: Object.assign({}, state.viewed) };
      state.revealAll = true;
      syncControls();
      renderList();
    }
    function afterPrint() {
      if (!printSnapshot) return;
      state.revealAll = false;
      state.viewed = printSnapshot.viewed;
      printSnapshot = null;
      syncControls();
      renderList();
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('beforeprint', beforePrint);
      window.addEventListener('afterprint', afterPrint);
    }

    syncControls();
    renderList();

    return {
      destroy: function () {
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('beforeprint', beforePrint);
          window.removeEventListener('afterprint', afterPrint);
        }
      }
    };
  }

  return {
    normalizeBank: normalizeBank,
    gradeQuestion: gradeQuestion,
    answerSource: answerSource,
    referenceKeys: referenceKeys,
    isGradable: isGradable,
    isSelfAssessable: isSelfAssessable,
    mount: mount
  };
});
