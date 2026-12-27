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
const { missingObjectiveAnswer, cleanAiAnswer } = require('./server.js');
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

console.log('quiz-engine: all assertions passed');
