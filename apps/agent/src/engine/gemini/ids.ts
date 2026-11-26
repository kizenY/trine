/**
 * Gemini 引擎（Antigravity CLI，`agy acp`）的常量。
 * 引擎 id 叫 gemini：用户心里它是「Gemini 引擎」，模型目录里也以 Gemini 为主（同时能跑别家模型）。
 */
export const GEMINI_ENGINE_ID = 'gemini';

/** 不指定模型：用 agy 自己的选择（settings.json 或账号默认） */
export const GEMINI_DEFAULT_MODEL = 'default';

/** 默认可执行文件 */
export const GEMINI_DEFAULT_BIN = 'agy';
