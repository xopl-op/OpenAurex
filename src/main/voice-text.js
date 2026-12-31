'use strict';

/**
 * Conservative command-oriented cleanup for DeepSeek ASR output.
 * DeepSeek's /v1/tools/asr endpoint has no language/hotword fields, so this
 * layer fixes common formatting noise and a broad set of well-known desktop
 * command misrecognitions before the transcript reaches the OpenAurex engine.
 * It never rewrites the meaning of a sentence.
 */

const HOMOPHONE_FIXES = [
  // System apps and panels.
  [/既是本|记是本|技术本|记事薄|记事本儿|计事本|记事簿/g, '记事本'],
  [/回收战|回收赞/g, '回收站'],
  [/控制面版|控制办版/g, '控制面板'],
  [/浏[览揽蓝流]器/g, '浏览器'],
  [/开始菜但|开始莱单/g, '开始菜单'],
  [/任务管理起/g, '任务管理器'],
  [/资源管理起/g, '资源管理器'],
  [/设备管理起/g, '设备管理器'],
  [/文件管理起/g, '文件管理器'],
  [/管理起(?![来了])/g, '管理器'],
  [/(打开|启动|运行|关闭|退出|切到|切换到)\s*计算起/g, '$1计算器'],
  [/(打开|启动|运行|关闭|退出|切到|切换到)\s*话图/g, '$1画图'],
  [/(打开|启动|运行|关闭|退出|切到|切换到)\s*[划化]图/g, '$1画图'],
  [/(打开|启动|运行)\s*设制/g, '$1设置'],
  // Common third-party apps people open by voice.
  [/爱奇异/g, '爱奇艺'],
  [/腾讯会以/g, '腾讯会议'],
  [/腾讯视屏/g, '腾讯视频'],
  [/百度网盆/g, '百度网盘'],
  [/斗音(?=\s*$|[\u4e00-\u9fff]|打开)/g, '抖音'],
  [/网意云音乐/g, '网易云音乐']
];

function polishVoiceCommand(input) {
  const original = String(input == null ? '' : input);
  let text = original.replace(/\s+/g, ' ').trim();
  if (!text) return { text: '', corrected: false };

  // Full-width ASCII letters / digits to half-width (keep Chinese punctuation like ，。？！).
  text = text
    .replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');

  // Leading filler interjections only ("嗯，打开…"), not meaningful words.
  text = text.replace(/^(?:(?:嗯+|呃+|额+|啊+|唉+)[，,、\s…]+)+/u, '');

  // Spelled-out product names -> canonical tokens the engine recognizes better.
  text = text
    .replace(/\b(?:v\s*s\s*code|vs\s*code|vscode)\b/gi, 'VS Code')
    .replace(/\bq\s*q\b/gi, 'QQ')
    .replace(/\bw\s*p\s*s\b/gi, 'WPS')
    .replace(/\bp\s*p\s*t\b/gi, 'PPT')
    .replace(/\bw\s*i\s*f\s*i\b/gi, 'Wi-Fi')
    .replace(/\b(?:c\s*h\s*r\s*o\s*m\s*e)\b/gi, 'Chrome')
    .replace(/\b(?:e\s*d\s*g\s*e)\b/gi, 'Edge')
    .replace(/\b(?:w\s*o\s*r\s*d)\b/gi, 'Word')
    .replace(/\b(?:e\s*x\s*c\s*e\s*l)\b/gi, 'Excel')
    .replace(/\b(?:c\s*m\s*d)\b/gi, 'CMD')
    .replace(/\bb\s*站/gi, 'B站');

  for (const [pattern, replacement] of HOMOPHONE_FIXES) text = text.replace(pattern, replacement);

  // Stuttered command from ASR: "打开打开记事本" -> "打开记事本".
  text = text.replace(/(打开|关闭|启动|运行|退出|切换到|切到)(?:\s*\1)+/g, '$1');

  // Chinese ASR sometimes inserts spaces between Han characters.
  text = text.replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1');
  // Spaces before CJK punctuation and duplicate spaces.
  text = text.replace(/\s+([，。！？、；：])/g, '$1').replace(/\s{2,}/g, ' ').trim();

  return { text, corrected: text !== original };
}

module.exports = { polishVoiceCommand, HOMOPHONE_FIXES };
