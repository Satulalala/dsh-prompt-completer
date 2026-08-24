/**
 * dsh-prompt-completer — client bundle (v3, no restart feature).
 *
 * One "补全" button in the composer tool row (`conversation.input.right`).
 *
 * Flow:
 *   1. Click reads the live draft from the textarea DOM.
 *   2. Local heuristics decide whether the prompt is too vague (very short,
 *      or missing goal/context/audience/constraints/style/format dimensions).
 *   3. Vague → a small question panel opens (3 questions, each optional;
 *      blanks are inferred by the LLM). Complete → one-click straight to LLM.
 *   4. POST /dsh-prompt-completer/complete { draft, goal?, constraints?,
 *      format? } → the host calls the configured LLM → completed prompt is
 *      written back into the draft.
 */
window.__ModuleLoader__.load({ id: 'dsh-prompt-completer', factory: (require) => {
  var module = { exports: {} }; var exports = module.exports;
  'use strict';

  const React = require('react');

  /* Six prompt dimensions (derived from CO-STAR / RTF): goal, context,
     audience/role, constraints, style, output format. Vague = zero text or
     ≥3 dimensions missing (or too short and missing the goal). */
  const HAS_GOAL = /写|做|生成|创建|帮我|翻译|总结|分析|修复|解释|设计|实现|整理|推荐|对比|规划|调查|计算|转换|抽取|提炼|改写|扩写|润色|解决|排查|部署|测试|调试|开发|构建|研究|回答|找|查|搜|列|介绍|讲讲|说明|模仿|复现|续写/;
  const HAS_CONTEXT = /鉴于|考虑到|背景|当前|我有|关于|情况是|因为|最近|这几天|团队|公司|客户|用户|项目|文档|报告|数据|日志|代码|文件|我们|我这边|目前/;
  const HAS_AUDIENCE = /面向|给|受众|读者|学生|客户|用户|管理者|领导|同事|新手|专家|作为|角色|扮演|你是一名|你是|针对/;
  const HAS_CONSTRAINT = /不要|必须|禁止|限制|不能|只能|不超过|不少于|少于|多于|注意|务必|避免|范围|截止|要求|条件|如果|除非|用中文|用英文|尽量|最好|需要|应当/;
  const HAS_STYLE = /语气|风格|正式|专业|口语|活泼|严肃|幽默|简洁|详尽|轻松|客观|友好|委婉|直接|用词|文风/;
  const HAS_FORMAT = /json|表格|列表|markdown|md|代码|文件|文档|csv|excel|word|ppt|svg|png|图表|大纲|清单|要点|段落|标题|目录|回复格式|格式|输出/;

  /** Returns { vague, missing } — vague when no text or ≥3 dimensions missing. */
  function analyzePrompt(text) {
    const t = (text || '').trim();
    const checks = [
      ['目标', HAS_GOAL, t.length >= 3],
      ['背景', HAS_CONTEXT, t.length >= 8],
      ['受众/角色', HAS_AUDIENCE, t.length >= 8],
      ['约束', HAS_CONSTRAINT, t.length >= 10],
      ['风格/语气', HAS_STYLE, t.length >= 10],
      ['输出格式', HAS_FORMAT, t.length >= 10],
    ];
    const missing = checks.filter(([, re, minLen]) => t.length < minLen || !re.test(t)).map(([label]) => label);
    return { vague: missing.length >= 3 || t.length === 0, missing, length: t.length };
  }

  /* ---------- DOM helpers ---------- */

  function findTextarea() {
    const composer = document.querySelector('[data-composer-card="true"]');
    if (!composer) return null;
    return composer.querySelector('textarea');
  }

  function readDraft() {
    const ta = findTextarea();
    return ta ? ta.value : '';
  }

  function writeDraft(text) {
    const ta = findTextarea();
    if (!ta) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, text);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    return true;
  }

  /* ---------- request (button becomes a glowing, cancellable progress bar) ---------- */

  /* 泛光蓝条进度（CSS 动画 + box-shadow 辉光，无 JS 定时器；hover 提示点击取消） */
  let progressStyleInjected = false;

  function renderProgress(btn, onCancel) {
    if (!progressStyleInjected) {
      const style = document.createElement('style');
      style.textContent = '@keyframes dsCompleteIndeterminate { 0% { left: -35%; } 100% { left: 100%; } }';
      document.head.appendChild(style);
      progressStyleInjected = true;
    }
    btn.textContent = '';
    btn.style.cssText =
      'position:relative;overflow:hidden;width:190px;padding:4px 8px;border-radius:10px;' +
      'background:linear-gradient(180deg,#ffffff,#eef4ff);border:1px solid #93c5fd;' +
      'cursor:pointer;font-size:11px;color:#1e3a8a;' +
      'box-shadow:0 0 18px rgba(59,130,246,.35),0 0 36px rgba(96,165,250,.18),inset 0 0 12px rgba(147,197,253,.25);' +
      'transition:box-shadow .25s ease;';
    const fill = document.createElement('span');
    // 泛光移动条：主蓝条 + 弥散辉光
    fill.style.cssText =
      'position:absolute;top:0;bottom:0;left:-35%;width:35%;' +
      'background:linear-gradient(90deg,rgba(59,130,246,.25),#3b82f6 60%,#60a5fa);' +
      'border-radius:10px;animation:dsCompleteIndeterminate 1.1s linear infinite;pointer-events:none;' +
      'box-shadow:0 0 14px rgba(59,130,246,.95),0 0 30px rgba(96,165,250,.55),0 0 48px rgba(147,197,253,.35);';
    const label = document.createElement('span');
    label.style.cssText = 'position:relative;z-index:1;font-weight:600;white-space:nowrap;pointer-events:none;color:#1e3a8a;';
    label.textContent = '补全中… 约 10 秒';
    // hover 时提示点击可取消；点击整个进度条 = 取消
    // 监听器必须具名记录、finish 时 removeEventListener 清理：否则上一轮的
    // 陈旧取消回调会残留到下次点击，抢先 writeDraft(旧草稿快照) 覆盖输入框
    const onEnter = () => { label.textContent = '点击以取消补全'; };
    const onLeave = () => { label.textContent = '补全中… 约 10 秒'; };
    const onClick = () => onCancel();
    btn.addEventListener('mouseenter', onEnter);
    btn.addEventListener('mouseleave', onLeave);
    btn.addEventListener('click', onClick);
    btn._dsProgressCleanup = () => {
      btn.removeEventListener('mouseenter', onEnter);
      btn.removeEventListener('mouseleave', onLeave);
      btn.removeEventListener('click', onClick);
    };
    btn.appendChild(fill);
    btn.appendChild(label);
  }

  function requestComplete(btn, payload) {
    if (btn.getAttribute('data-busy') === '1') return;
    btn.setAttribute('data-busy', '1');
    const controller = new AbortController();
    let cancelled = false;
    const startDraft = readDraft();   // 取消时恢复原草稿

    const finish = (restore) => {
      if (btn._dsProgressCleanup) {
        btn._dsProgressCleanup();
        btn._dsProgressCleanup = null;
      }
      if (restore) {
        btn.style.cssText = OriginalBtnStyle;
        btn.textContent = '补全';   // React 元素不是 DOM Node，不能 appendChild——直接设文本
      }
      // 延迟一帧释放 busy：本次点击还会冒泡到 React 根委托触发 onClick，
      // 立即释放会导致「取消瞬间又自动重启一次补全」；busy 拦住它
      setTimeout(() => btn.removeAttribute('data-busy'), 0);
    };

    renderProgress(btn, () => {
      cancelled = true;
      controller.abort();
      writeDraft(startDraft);   // 取消：恢复用户原草稿
      finish(true);
    });

    fetch('/dsh-prompt-completer/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
      .then((resp) => resp.json())
      .then((data) => {
        if (cancelled) return;
        if (data && data.ok && typeof data.completed === 'string') {
          const text = data.completed.trim();
          if (text) writeDraft(text);
          if (data.truncated) {
            notifyPanel('已达 10 秒上限，已回填截断结果（Ctrl+Z 可撤销）', false);
          }
          finish(true);
        } else {
          const used = data && data.route && data.route.provider ? '模型：' + data.route.provider + '/' + data.route.model + '；' : '';
          const err = (data && data.error) || '未知错误';
          if (typeof err === 'string' && err.includes('timed out')) {
            // 超时不是失败：后台仍在生成，稍后再点一次直接取回完整结果
            notifyPanel('补全未在 10 秒内完成，后台继续生成中——再点一次「补全」直接取回完整结果', false);
          } else {
            notifyPanel('补全失败：' + used + err, true);
          }
          finish(true);
        }
      })
      .catch((error) => {
        if (cancelled) return;
        notifyPanel('补全请求出错：' + (error && error.message ? error.message : String(error)), true);
        finish(true);
      });
  }

  /** 按钮原始样式（恢复用）。 */
  const OriginalBtnStyle = [
    'display:inline-flex;align-items:center;gap:5px;padding:4px 10px;margin:0;border-radius:8px;font-size:11.5px;line-height:1.3;',
    'font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:rgba(99,102,241,.14);color:#6366f1;',
    'border:1px solid rgba(99,102,241,.4);cursor:pointer;font-weight:600;user-select:none;',
  ].join('')

  /* ---------- question panel (plain DOM; only for vague drafts) ---------- */

  const PANEL_ID = 'dsh-prompt-completer-panel';
  const QUESTIONS = [
    { key: 'goal', label: '你想让 AI 做什么？（目标）', ph: '可留空，由 AI 推断' },
    { key: 'constraints', label: '有什么限制？（语气/长度/不要做什么）', ph: '可留空，由 AI 推断' },
    { key: 'format', label: '期望什么输出形式？（列表/表格/JSON/代码…）', ph: '可留空，由 AI 推断' },
  ];

  function openQuestionPanel(btn, draft, missing) {
    closeQuestionPanel();
    const mask = document.createElement('div');
    mask.id = PANEL_ID;
    mask.style.cssText =
      'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.25);' +
      'display:flex;align-items:flex-end;justify-content:center;padding:0 24px 96px;';
    const card = document.createElement('div');
    card.style.cssText =
      'width:520px;max-width:92vw;background:#fff;color:#1f2328;border:1px solid rgba(0,0,0,.12);' +
      'border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.28);padding:16px 18px 14px;' +
      'font:13px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;';

    const title = document.createElement('div');
    title.style.cssText = 'font-size:14px;font-weight:600;margin-bottom:4px;';
    title.textContent = '提示词较空泛，回答几个问题补全更精准';
    const sub = document.createElement('div');
    sub.style.cssText = 'font-size:11.5px;color:#57606a;margin-bottom:12px;';
    sub.textContent = '检测到缺少：' + missing.join('、') + '。均可留空，留空由 AI 推断。';

    const fields = [];
    for (const q of QUESTIONS) {
      const label = document.createElement('div');
      label.textContent = q.label;
      label.style.cssText = 'font-size:12px;color:#57606a;margin:8px 0 3px;';
      const input = document.createElement('input');
      input.type = 'text';
      input.placeholder = q.ph;
      input.style.cssText =
        'width:100%;box-sizing:border-box;padding:6px 9px;border:1px solid rgba(0,0,0,.16);' +
        'border-radius:7px;font:12px/1.4 inherit;color:#1f2328;background:#fff;outline:none;';
      card.appendChild(label);
      card.appendChild(input);
      fields.push({ key: q.key, input });
    }

    const foot = document.createElement('div');
    foot.style.cssText = 'display:flex;justify-content:flex-end;gap:8px;margin-top:14px;';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '取消';
    cancel.style.cssText = 'padding:6px 14px;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;background:transparent;color:#57606a;border:1px solid rgba(0,0,0,.16);';
    const go = document.createElement('button');
    go.type = 'button';
    go.textContent = 'AI 补全';
    go.style.cssText = 'padding:6px 14px;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;background:#059669;color:#fff;border:1px solid #047857;';
    foot.appendChild(cancel);
    foot.appendChild(go);
    card.appendChild(title);
    card.appendChild(sub);
    card.appendChild(foot);
    mask.appendChild(card);
    document.body.appendChild(mask);

    cancel.addEventListener('click', () => closeQuestionPanel());
    go.addEventListener('click', () => {
      const answers = {};
      for (const f of fields) answers[f.key] = f.input.value.trim();
      closeQuestionPanel();
      requestComplete(btn, buildPayload(draft, answers));
    });
    mask.addEventListener('click', (ev) => { if (ev.target === mask) closeQuestionPanel(); });
    fields[0].input.focus();
  }

  function closeQuestionPanel() {
    const el = document.getElementById(PANEL_ID);
    if (el) el.remove();
  }

  /** Minimal inline notice (no native alert). */
  function notifyPanel(msg, isError) {
    closeQuestionPanel();
    const el = document.createElement('div');
    el.style.cssText =
      'position:fixed;top:18px;left:50%;transform:translateX(-50%);z-index:2147483002;' +
      'padding:10px 18px;border-radius:10px;font:12.5px/1.4 system-ui,"Microsoft YaHei",sans-serif;' +
      'box-shadow:0 8px 30px rgba(0,0,0,.25);' + (isError
        ? 'background:#fef2f2;color:#b91c1c;border:1px solid #fecaca;'
        : 'background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;');
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  /* ---------- button ---------- */

  /** 当前选中模型缓存（render 时异步刷新，点击时随请求携带，host 用之代替固定默认）。 */
  const currentModel = { provider: null, model: null, error: null };

  function refreshCurrentModel(ctx, sessionId) {
    if (!sessionId || !ctx || !ctx.connection || !ctx.connection.api) {
      currentModel.error = 'connection 服务不可用';
      return;
    }
    ctx.connection.api.sessions.models({ sessionId })
      .then((resp) => {
        const result = resp && resp.result;
        if (result && result.ok && result.value && result.value.current) {
          const cur = result.value.current;
          currentModel.provider = cur.provider;
          currentModel.model = cur.model;
          currentModel.error = null;
        } else {
          currentModel.error = (result && result.error && (result.error.code || result.error.message)) || '目录读取失败';
        }
      })
      .catch((e) => { currentModel.error = e && e.message ? e.message : String(e); });
  }

  function buildPayload(draft, extra) {
    const payload = { draft };
    if (extra && typeof extra === 'object') {
      for (const k of ['goal', 'constraints', 'format']) if (extra[k]) payload[k] = extra[k];
    }
    if (currentModel.provider && currentModel.model) {
      payload.provider = currentModel.provider;   // 用当前选中模型，不固定默认
      payload.model = currentModel.model;
      // 故意不传 reasoningEffort：适配器档位目录不可靠（曾取到不存在的 min 报
      // UNSUPPORTED_REASONING_EFFORT），不传让适配器走默认档，最稳。
    }
    return payload;
  }

  function onComplete(btn, props) {
    const draft = readDraft();
    const report = analyzePrompt(draft);
    if (report.vague) {
      openQuestionPanel(btn, draft, report.missing);
      return;
    }
    requestComplete(btn, buildPayload(draft));
  }

  function CompleteButton(props) {
    const sparkle = React.createElement('svg', {
      width: 13, height: 13, viewBox: '0 0 24 24',
      fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
      'aria-hidden': 'true', style: { flex: 'none' },
    }, [
      React.createElement('path', { d: 'M12 3v4M12 17v4M3 12h4M17 12h4' }),
      React.createElement('path', { d: 'M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8' }),
    ]);
    // render 时刷新当前选中模型缓存（输入/会话变化会触发重渲染）
    if (props && props.session && props.session.sessionId) {
      refreshCurrentModel(props.ctx, props.session.sessionId);
    }
    return React.createElement('button', {
      type: 'button',
      'data-ds-complete': '1',
      title: '补全提示词（当前模型：' + (currentModel.error ? '获取失败：' + currentModel.error : currentModel.provider && currentModel.model ? currentModel.provider + '/' + currentModel.model : '未获取到模型缓存') + '）；空泛时先问几个关键问题再补全并回填',
      onClick: (event) => onComplete(event.currentTarget, props),
      style: {
        display: 'inline-flex', alignItems: 'center', gap: 5,
        padding: '4px 10px', margin: 0,
        borderRadius: 8, fontSize: 11.5, lineHeight: 1.3,
        fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
        background: 'rgba(99,102,241,.14)', color: '#6366f1',
        border: '1px solid rgba(99,102,241,.4)',
        cursor: 'pointer', fontWeight: 600, userSelect: 'none',
      },
    }, [
      sparkle,
      React.createElement('span', { style: { fontWeight: 600 } }, '补全'),
    ]);
  }

  function apply(ctx) {
    ctx.slots.inject('conversation.input.right', () =>
      ctx.slots.register(
        {
          name: 'conversation.input.right',
          id: 'dsh-prompt-completer',
          order: -100,
          label: () => 'prompt-completer',
        },
        (props) => React.createElement(CompleteButton, { ctx, ...props }),
      ),
    );
  }

  module.exports = { inject: ['slots', 'connection'], apply, _internals: { analyzePrompt, renderProgress } };
  return module.exports;
} });