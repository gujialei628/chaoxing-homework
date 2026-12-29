'use strict';
// 运行：node quiz.test.js
const assert = require('assert');
const { normalizeBank, gradeQuestion, isGradable, isSelfAssessable, answerSource, referenceKeys } = require('./public/quiz-engine.js');

const bank = {
  courses: {
    c1: {
      name: '示例课程',
      assignments: {
        a1: {
          title: '示例作业', status: '已完成', questions: [
            { qid: 's1', type: '单选题', score: '2', stem: '单选题题干', options: [
              { text: 'A项', correct: false }, { text: 'B项', correct: false }, { text: 'C项', correct: true }, { text: 'D项', correct: false }
            ], analysis: '解析一', points: ['知识点一'] },
            { qid: 'm1', type: '多选题', score: '3', stem: '多选题题干', options: [
              { text: '甲', correct: true }, { text: '乙', correct: false }, { text: '丙', correct: true }, { text: '丁', correct: false }
            ], myAnswer: 'AC' },
            { qid: 'j1', type: '判断题', score: '2', stem: '有明确答案的判断题', answer: '错', myAnswer: '错' },
            { qid: 'j2', type: '判断题', score: '2', stem: '没有标准答案的判断题', myAnswer: '对', analysis: '模型解析' },
            { qid: 's2', type: '单选题', score: '2', stem: '未公布答案的单选题', options: [
              { text: '甲', correct: false }, { text: '乙', correct: false }
            ], myAnswer: 'A :甲;', analysis: '模型解析' },
            { qid: 'q1', type: '计算题', score: '10', stem: '计算题干', myAnswer: '原提交过程', analysis: '模型解析', points: ['计算知识点'] }
          ]
        }
      }
    }
  }
};

const model = normalizeBank(bank);
const qs = model.courses[0].assignments[0].questions;
assert.strictEqual(model.courses.length, 1);
assert.strictEqual(qs.length, 6);
assert.strictEqual(new Set(qs.map(q => q.id)).size, 6);
assert.deepStrictEqual(qs.map(q => q.kind), ['single', 'multi', 'judge', 'judge', 'single', 'recall']);
assert.deepStrictEqual(qs[0].correctKeys, ['C']);
assert.deepStrictEqual(qs[1].correctKeys, ['A', 'C']);
assert.deepStrictEqual(qs[2].correctKeys, ['错']);
assert.deepStrictEqual(qs[2].options.map(o => o.key), ['对', '错']);
assert.deepStrictEqual(qs[3].correctKeys, []);
assert.deepStrictEqual(qs[3].options.map(o => o.key), ['对', '错']);
assert.strictEqual(isGradable(qs[3]), false);
assert.strictEqual(isSelfAssessable(qs[3]), true);
assert.deepStrictEqual(qs[4].correctKeys, []);
assert.deepStrictEqual(qs[4].aiKeys, []);
assert.strictEqual(isSelfAssessable(qs[4]), true);
assert.strictEqual(answerSource(qs[4]), 'self');
assert.strictEqual(qs[4].myAnswer, 'A :甲;');
assert.strictEqual(qs[5].correctKeys.length, 0);
assert.strictEqual(answerSource(qs[5]), '');
assert.ok(qs[0].searchText.includes('知识点一'));

assert.strictEqual(gradeQuestion(qs[0], ['C']), true);
assert.strictEqual(gradeQuestion(qs[0], ['A']), false);
assert.strictEqual(gradeQuestion(qs[1], ['C', 'A']), true);
assert.strictEqual(gradeQuestion(qs[1], ['A']), false);
assert.strictEqual(gradeQuestion(qs[1], ['A', 'C', 'D']), false);
assert.strictEqual(gradeQuestion(qs[2], ['错']), true);
assert.strictEqual(gradeQuestion(qs[2], ['对']), false);
assert.strictEqual(gradeQuestion(qs[3], ['对']), null);
assert.strictEqual(gradeQuestion(qs[4], ['A']), null);

// 平台没公布答案时，可选择作答；有独立的结构化 AI 参考答案就自动判分，否则交给自评。
const aiQs = normalizeBank({ courses: { c: { assignments: { a: { questions: [
  { qid: 'ai1', type: '单选题', options: [{ text: '甲' }, { text: '乙' }, { text: '丙' }], aiAnswer: ' C ' },
  { qid: 'ai2', type: '多选题', options: [{ text: '甲' }, { text: '乙' }, { text: '丙' }, { text: '丁' }], aiAnswer: 'c、a' },
  { qid: 'ai3', type: '判断题', aiAnswer: '对' },
  { qid: 'ai4', type: '单选题', options: [{ text: '甲' }, { text: '乙' }], aiAnswer: 'AB' },
  { qid: 'off1', type: '单选题', options: [{ text: '甲', correct: true }, { text: '乙' }], aiAnswer: 'B' }
] } } } } }).courses[0].assignments[0].questions;
assert.deepStrictEqual(aiQs.map(q => q.aiKeys), [['C'], ['A', 'C'], ['对'], [], []]);
assert.deepStrictEqual(aiQs.map(answerSource), ['ai', 'ai', 'ai', 'self', 'official']);
assert.deepStrictEqual(aiQs.map(isGradable), [true, true, true, false, true]);
assert.deepStrictEqual(aiQs.map(isSelfAssessable), [false, false, false, true, false]);
assert.deepStrictEqual(referenceKeys(aiQs[1]), ['A', 'C']);
assert.strictEqual(gradeQuestion(aiQs[0], ['C']), true);
assert.strictEqual(gradeQuestion(aiQs[0], ['A']), false);
assert.strictEqual(gradeQuestion(aiQs[1], ['A', 'C']), true);
assert.strictEqual(gradeQuestion(aiQs[1], ['A']), false);
assert.strictEqual(gradeQuestion(aiQs[2], ['对']), true);
assert.strictEqual(gradeQuestion(aiQs[3], ['A']), null);
assert.strictEqual(gradeQuestion(aiQs[4], ['B']), false);

// 原始作业页的判断题选项是「A. 对 / B. 错」；入库后统一成「对 / 错」两个可直接点选的键。
const fromMarkedJudge = normalizeBank({ courses: { c: { assignments: { a: { questions: [
  { qid: 'jx', type: '判断题', stem: '有标记答案的判断题', options: [{ text: '对', correct: false }, { text: '错', correct: true }] }
] } } } } }).courses[0].assignments[0].questions[0];
assert.strictEqual(fromMarkedJudge.kind, 'judge');
assert.deepStrictEqual(fromMarkedJudge.correctKeys, ['错']);
assert.deepStrictEqual(fromMarkedJudge.options.map(o => [o.key, o.correct]), [['对', false], ['错', true]]);
assert.strictEqual(isGradable(fromMarkedJudge), true);

// ID 在同一数据上必须稳定；缺 qid 时使用作业内序号兜底。
assert.deepStrictEqual(normalizeBank(bank).courses[0].assignments[0].questions.map(q => q.id), qs.map(q => q.id));
const noQid = normalizeBank({ courses: { c: { assignments: { a: { questions: [{ type: '简答题', stem: 'x' }] } } } } });
assert.strictEqual(noQid.courses[0].assignments[0].questions[0].id, 'c|a|#0');

// 只给缺官方答案的客观题补 AI 参考答案，并把模型可能带回的废话收成稳定格式。
const { missingObjectiveAnswer, cleanAiAnswer, parseQuestions, officialKey, extractLookUrl, workReportLook, parseJsonLoose } = require('./server.js');
assert.strictEqual(missingObjectiveAnswer({ type: '单选题', options: [{ text: '甲' }, { text: '乙' }] }), true);
assert.strictEqual(missingObjectiveAnswer({ type: '单选题', options: [{ text: '甲', correct: true }, { text: '乙' }] }), false);
assert.strictEqual(missingObjectiveAnswer({ type: '多选题', options: [] }), false);
assert.strictEqual(missingObjectiveAnswer({ type: '判断题' }), true);
assert.strictEqual(missingObjectiveAnswer({ type: '判断题', answer: '对' }), false);
assert.strictEqual(missingObjectiveAnswer({ type: '计算题', options: [{ text: '甲' }] }), false);
assert.strictEqual(cleanAiAnswer('单选题', ' C '), 'C');
assert.strictEqual(cleanAiAnswer('单选题', 'Answer: c'), 'C');
assert.strictEqual(cleanAiAnswer('单选题', '选A或B'), '');
assert.strictEqual(cleanAiAnswer('多选题', 'c、A，a'), 'AC');
assert.strictEqual(cleanAiAnswer('多选题', 'AC项正确'), 'AC');
assert.strictEqual(cleanAiAnswer('判断题', '正确'), '对');
assert.strictEqual(cleanAiAnswer('判断题', 'B'), '错');
assert.strictEqual(cleanAiAnswer('判断题', '也许'), '');

// 作业页的真实答案结构：正确答案在 rightAnswerContent，解析在 qtAnalysis；
// right_v1.png 只出现在用户答对的选项上，不能用它判断标准答案。
const workHtml = `
<div id="questionBlock101">
  <span class="stemGray">(单选题，4.2 分)</span>
  <div class="Picdiv workTextWrap qtContent"><p>单选</p></div>
  <div class="optionDiv">
    <div class="optionCon"><span class="wrIcon"><img src="/wrong_v1.png"/></span><div class="ptag workTextWrap qtDetail">A.<p>甲</p></div></div>
    <div class="optionCon"><span class="wrIcon"></span><div class="ptag workTextWrap qtDetail">B.<p>乙</p></div></div>
    <div class="optionCon"><span class="wrIcon"><img src="/wrong_v1.png"/></span><div class="ptag workTextWrap qtDetail">C.<p>丙</p></div></div>
  </div>
  <div class="answerDiv noBg"><div class="answerPtit">
    <span role="option">正确答案<span class="greenColor rightAnswerContent">B</span></span>
    <span role="option">我的答案：<span class="redColor stuAnswerContent">C</span></span>
  </div>
  <div class="Answer_analysis"><span class="analysis_pcon qtAnalysis"><p>官方解析 <b>B</b></p></span></div></div>
</div>
<div id="questionBlock102">
  <span class="stemGray">(多选题，3 分)</span>
  <div class="qtContent"><p>多选</p></div>
  <div class="optionCon"><span class="wrIcon"></span><div class="ptag qtDetail">A.<p>甲</p></div></div>
  <div class="optionCon"><span class="wrIcon"></span><div class="ptag qtDetail">B.<p>乙</p></div></div>
  <div class="optionCon"><span class="wrIcon"></span><div class="ptag qtDetail">C.<p>丙</p></div></div>
  <div class="optionCon"><span class="wrIcon"></span><div class="ptag qtDetail">D.<p>丁</p></div></div>
  <div class="answerDiv"><span>正确答案<span class="greenColor rightAnswerContent">ACD</span></span>
    <span>我的答案：<span class="stuAnswerContent">AC</span></span></div>
</div>
<div id="questionBlock103">
  <span class="stemGray">(判断题，2 分)</span>
  <div class="qtContent"><p>判断</p></div>
  <div class="optionCon"><span class="wrIcon"></span><p class="qtDetail">A. 对</p></div>
  <div class="optionCon"><span class="wrIcon"><img src="/wrong_v1.png"/></span><p class="qtDetail">B. 错</p></div>
  <div class="answerDiv"><span>正确答案 <span class="greenColor rightAnswerContent">对</span></span>
    <span>我的答案：<span class="stuAnswerContent">错</span></span></div>
</div>
<div id="questionBlock104">
  <span class="stemGray">(填空题，5 分)</span>
  <div class="qtContent"><p>填空</p></div>
  <div class="optionCon pad12"><span class="wrIcon"></span><div class="ptag stuAnswerContent"><i>(1)</i><p>吸收</p></div></div>
  <div class="optionCon pad12"><span class="wrIcon"></span><div class="ptag stuAnswerContent"><i>(2)</i><p>环境</p></div></div>
  <div class="answerDiv"><div class="Answer_analysis"><span class="analysis_tit">正确答案：</span>
    <p class="analysis_pcon greenColor rightAnswerContent">(1) <p>吸收；吸取</p></p>
    <p class="analysis_pcon greenColor rightAnswerContent">(2) <p>环境；环境介质</p></p>
  </div></div>
</div>
<div id="questionBlock105">
  <span class="stemGray">(简答题，4 分)</span>
  <div class="qtContent"><p>简答</p></div>
  <div class="optionDiv workTextWrap stuAnswerContent"><p>我的答案原文</p></div>
  <div class="answerDiv"><span class="analysis_pcon greenColor rightAnswerContent"> <p>参考答案</p> </span></div>
</div>`;
const parsed = parseQuestions(workHtml);
assert.strictEqual(parsed.length, 5);
const [single, multi, judge, fill, essay] = parsed;
assert.deepStrictEqual(single.options.map(o => o.correct), [false, true, false]);
assert.strictEqual(single.answer, 'B');
assert.strictEqual(single.myAnswer, 'C');
assert.strictEqual(single.officialAnalysis, '官方解析 B');
assert.deepStrictEqual(multi.options.map(o => o.correct), [true, false, true, true]);
assert.strictEqual(multi.answer, 'ACD');
assert.strictEqual(multi.myAnswer, 'AC');
assert.deepStrictEqual(judge.options.map(o => o.text), ['对', '错']);
assert.deepStrictEqual(judge.options.map(o => o.correct), [true, false]);
assert.strictEqual(judge.answer, '对');
assert.strictEqual(judge.myAnswer, '错');
assert.strictEqual(fill.options.length, 0);
assert.strictEqual(fill.answer, '(1) 吸收；吸取\n(2) 环境；环境介质');
assert.strictEqual(fill.myAnswer, '(1) 吸收\n(2) 环境');
assert.strictEqual(fill.officialAnalysis, '');
assert.strictEqual(essay.answer, '参考答案');
assert.strictEqual(essay.myAnswer, '我的答案原文');

const parsedQs = normalizeBank({ courses: { c: { assignments: { a: { questions: parsed.slice(0, 3) } } } } })
  .courses[0].assignments[0].questions;
assert.deepStrictEqual(parsedQs.map(q => q.correctKeys), [['B'], ['A', 'C', 'D'], ['对']]);
assert.deepStrictEqual(parsedQs.map(answerSource), ['official', 'official', 'official']);
assert.strictEqual(gradeQuestion(parsedQs[0], ['C']), false);
assert.strictEqual(officialKey(single), 'B');
assert.strictEqual(officialKey({ type: '单选题', options: [{ text: '甲' }] }), '');

// 作业报告页里的 JS 拼接片段不能被当成完整详情地址；报告页要按题 id 点开。
assert.strictEqual(extractLookUrl(`var u = "/work/phone/selectWorkQuestionYiPiYue?courseId=" + id;`), '');
const reportHtml = `
<input type="hidden" id="courseId" value="1" />
<input type="hidden" id="classId" value="2" />
<input type="hidden" id="workId" value="3" />
<input type="hidden" id="answerId" value="4" />
<input type="hidden" id="stutus" value="4" />
<input type="hidden" id="times" value="0" />
<dl data="405994084" role="none"></dl>`;
assert.strictEqual(workReportLook(reportHtml),
  'https://mooc1-api.chaoxing.com/mooc-ans/work/phone/selectWorkQuestionYiPiYue?courseId=1&classId=2&workId=3&workAnswerId=4&questionLinkId=405994084&status=4&isReport=false&mooc=1&times=0&isAccessibility=&ut=s');
assert.strictEqual(workReportLook('<div>普通作业页</div>'), '');

assert.deepStrictEqual(parseJsonLoose('[{"i":0,"analysis":"x"}]'), [{ i: 0, analysis: 'x' }]);
assert.deepStrictEqual(parseJsonLoose('```json\n[{"i":0}]\n```'), [{ i: 0 }]);
assert.deepStrictEqual(parseJsonLoose('结果：{"i":0}'), { i: 0 });

console.log('quiz-engine: all assertions passed');
