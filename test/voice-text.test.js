'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { polishVoiceCommand } = require('../src/main/voice-text');

test('strips leading filler interjections and normalizes full-width text', () => {
  assert.deepEqual(polishVoiceCommand('嗯，打开计算器'), { text: '打开计算器', corrected: true });
  assert.deepEqual(polishVoiceCommand('呃…… 嗯 打开设置'), { text: '打开设置', corrected: true });
  assert.equal(polishVoiceCommand('打开ＡＰＰ').text, '打开APP');
  assert.equal(polishVoiceCommand('打开计算器，').text, '打开计算器，');
});

test('canonicalizes spelled-out desktop product names', () => {
  assert.equal(polishVoiceCommand('打开 v s code').text, '打开 VS Code');
  assert.equal(polishVoiceCommand('打开 vs code').text, '打开 VS Code');
  assert.equal(polishVoiceCommand('打开 vscode').text, '打开 VS Code');
  assert.equal(polishVoiceCommand('打开 q q').text, '打开 QQ');
  assert.equal(polishVoiceCommand('打开 w p s').text, '打开 WPS');
  assert.equal(polishVoiceCommand('打开 p p t').text, '打开 PPT');
  assert.equal(polishVoiceCommand('打开 w i f i').text, '打开 Wi-Fi');
});

test('fixes common ASR homophones for desktop commands and app names', () => {
  assert.deepEqual(polishVoiceCommand('打开既是本'), { text: '打开记事本', corrected: true });
  assert.equal(polishVoiceCommand('打开记事薄').text, '打开记事本');
  assert.equal(polishVoiceCommand('打开计算起').text, '打开计算器');
  assert.equal(polishVoiceCommand('打开话图').text, '打开画图');
  assert.equal(polishVoiceCommand('打开浏揽器').text, '打开浏览器');
  assert.equal(polishVoiceCommand('打开回收战').text, '打开回收站');
  assert.equal(polishVoiceCommand('打开控制面版').text, '打开控制面板');
  assert.equal(polishVoiceCommand('打开资源管理起').text, '打开资源管理器');
  assert.equal(polishVoiceCommand('打开设制').text, '打开设置');
  // Only "计算起" after an action verb is rewritten; plain "计算机" is untouched.
  assert.equal(polishVoiceCommand('我的计算机').text, '我的计算机');
  assert.equal(polishVoiceCommand('打开计算机').text, '打开计算机');
});

test('removes spaces between Chinese characters but keeps normal English spacing', () => {
  assert.equal(polishVoiceCommand('打 开 记 事 本').text, '打开记事本');
  assert.equal(polishVoiceCommand('open notepad please').text, 'open notepad please');
  assert.equal(polishVoiceCommand('打开 VS Code 并新建文件').text, '打开 VS Code 并新建文件');
});

test('clean text is returned unchanged and empty input is safe', () => {
  const clean = polishVoiceCommand('把当前窗口最大化');
  assert.equal(clean.text, '把当前窗口最大化');
  assert.equal(clean.corrected, false);
  assert.deepEqual(polishVoiceCommand(''), { text: '', corrected: false });
  assert.deepEqual(polishVoiceCommand(null), { text: '', corrected: false });
});

test('fixes manager/panel homophones, spelled-out browsers, app aliases and stutters', () => {
  assert.equal(polishVoiceCommand('打开任务管理起').text, '打开任务管理器');
  assert.equal(polishVoiceCommand('打开设备管理起').text, '打开设备管理器');
  assert.equal(polishVoiceCommand('打开文件管理起').text, '打开文件管理器');
  assert.equal(polishVoiceCommand('管理起来了').text, '管理起来了', 'normal verb phrases stay untouched');
  assert.equal(polishVoiceCommand('打开 c h r o m e').text, '打开 Chrome');
  assert.equal(polishVoiceCommand('打开 e d g e').text, '打开 Edge');
  assert.equal(polishVoiceCommand('打开 e x c e l').text, '打开 Excel');
  assert.equal(polishVoiceCommand('打开 c m d').text, '打开 CMD');
  assert.equal(polishVoiceCommand('打开 b 站').text, '打开 B站');
  assert.equal(polishVoiceCommand('打开斗音').text, '打开抖音');
  assert.equal(polishVoiceCommand('打开爱奇异').text, '打开爱奇艺');
  assert.equal(polishVoiceCommand('打开腾讯会以').text, '打开腾讯会议');
  assert.equal(polishVoiceCommand('打开百度网盆').text, '打开百度网盘');
  assert.equal(polishVoiceCommand('打开打开记事本').text, '打开记事本');
  assert.equal(polishVoiceCommand('打开 打开 记事本').text, '打开记事本');
});
