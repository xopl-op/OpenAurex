'use strict';

/**
 * Local barge-in / correction semantics. Zero model tokens: every utterance
 * that arrives while the engine is working is classified and canonicalized
 * before it ever enters the LLM conversation.
 */

const CANCEL_RE = /^(?:停|停下|停止|别动|先别|别做了|取消|算了|不要了|不用了|中止|停一下|打住)(?:[，。！？\s]|$)/;
const EXPLICIT_CANCEL_RE = /^(?:先别动|别动|取消)(?:[，,、\s]*(?:取消|别做|别弄|不要|算了|刚才的操作|刚才))*(?:[。！？\s]|$)/;
const UNDO_RE = /^(?:撤销|撤回|退回|关掉刚才)(?:上一步|上一条|刚才的操作|刚才那步|刚才|操作)?(?:[，。！？\s]|$)/i;
const RESUME_RE = /^(?:继续|接着做|接着来)(?:刚才的那个|刚才那个|刚才的任务|刚才|那个|上一步)?(?:[，。！？\s]|$)/;
const REPLACE_RE = /(不是|不对|错了|改一下|改成|改为|换成|换一个|重来|重新|先不要|别|而是)/;
const APPEND_RE = /^(?:再加|另外|顺便|还有|补充)/;

/** Rough token estimate for Chinese-heavy desktop commands (relative metric). */
function estimateTokens(text) {
  const s = String(text == null ? '' : text);
  const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
  const other = Math.max(0, s.length - cjk);
  return Math.ceil(cjk * 1.05 + other / 3.5);
}

function clean(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

/**
 * @param {string} rawText already-polished ASR transcript
 * @param {{lastInstruction?:string, bargeIn?:boolean, context?:string}} context
 */
function analyzeCorrection(rawText, context = {}) {
  const text = clean(rawText);
  if (!text) return { kind: 'empty', local: true, canonical: '', bargeIn: !!context.bargeIn, rawTokens: 0, savedTokens: 0 };

  const rawTokens = estimateTokens(text);
  const bargeIn = !!context.bargeIn;

  if (CANCEL_RE.test(text) || EXPLICIT_CANCEL_RE.test(text)) {
    return {
      kind: 'cancel',
      local: true,
      canonical: '',
      bargeIn,
      rawTokens,
      savedTokens: rawTokens,
      reason: '取消/停止在本地清空队列，不调用模型'
    };
  }
  if (UNDO_RE.test(text)) {
    const canonical = '撤销上一步';
    return {
      kind: 'undo',
      local: false,
      canonical,
      bargeIn,
      rawTokens,
      savedTokens: Math.max(0, rawTokens - estimateTokens(canonical)),
      reason: '归一化为最短撤销指令'
    };
  }
  if (RESUME_RE.test(text)) {
    const canonical = '继续刚才的任务';
    return {
      kind: 'resume',
      local: false,
      canonical,
      bargeIn,
      rawTokens,
      savedTokens: Math.max(0, rawTokens - estimateTokens(canonical)),
      reason: '归一化为最短继续指令'
    };
  }

  if (REPLACE_RE.test(text)) {
    // Strip leading negation phrases but keep the user's replacement intact.
    let payload = text
      .replace(/^(?:不是|不对|错了|不对不对|啊不是|哎不是|改一下|重新来|重来|重新|先不要)[，,、\s]*/u, '')
      .replace(/^(?:不是|不对|错了|不要|别弄了)[^，,]{0,20}[，,]\s*/u, '')
      .replace(/^(?:把|帮我|请|麻烦)?(?:刚才|上面|上一条|前面)?(?:那个|这个)?(?:改成|改为|换成|换一个|别弄了[，,]?改成|不要了[，,]?换成|而是)/u, '')
      .replace(/^(?:别|不要)(?:做|开|点|弄)?[，,、\s]*/u, '')
      .replace(/^来[，,、\s]*/u, '')
      .trim();
    if (!payload) payload = text;
    const canonical = '改：' + payload;
    return {
      kind: 'replace',
      local: false,
      canonical,
      bargeIn,
      rawTokens,
      savedTokens: Math.max(0, rawTokens - estimateTokens(canonical)),
      reason: '纠偏压缩为单条更正指令，避免重复语境'
    };
  }

  if (APPEND_RE.test(text)) {
    const canonical = '加：' + text.replace(APPEND_RE, '').trim();
    return {
      kind: 'append',
      local: false,
      canonical,
      bargeIn,
      rawTokens,
      savedTokens: Math.max(0, rawTokens - estimateTokens(canonical)),
      reason: '补充指令前缀化，减少歧义重试'
    };
  }

  return {
    kind: bargeIn ? 'interrupt' : 'command',
    local: false,
    canonical: text,
    bargeIn,
    rawTokens,
    savedTokens: 0,
    reason: bargeIn ? '打断后新指令直接接管' : '普通指令'
  };
}

module.exports = { analyzeCorrection, estimateTokens, CANCEL_RE, REPLACE_RE };
