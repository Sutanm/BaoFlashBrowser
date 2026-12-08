/**
 * 页面侧读取「这一组账号密码」的脚本源码。
 *
 * ## 为什么集中在这里
 *
 * 捕获快照（`password-capture.ts`）与回读明文（`index.ts`）**必须用同一套字段选择规则**。
 * 两处各写一份，迟早会分叉——2026-12-07 就出现过：快照取对了、回读取错了，
 * 表现为"气泡里的账号是错的"。
 *
 * ## 为什么搬老项目的实现
 *
 * 用户实测 7k7k：气泡里显示的用户名是 **「挑战英雄」**（左侧游戏列表里的文字），
 * 而不是真实账号。我的第一版只有一句
 * `form.querySelector('input[type="text"]...')`——太粗糙：
 *
 * - 它不看输入框**是否可见**（站点常埋隐藏的 text 输入当占位）；
 * - 它不按语义挑（`autocomplete=username` / `name=user` / `placeholder=账号` 都不看）；
 * - 它取"第一个"，而表单里第一个 text 往往是搜索框。
 *
 * 老项目的 `findUsername()` 用三条递进判据解决了这件事，而且经过 7k7k/4399 真机验证。
 * 这里**照搬它的判据**（不是照抄代码风格），只是换成 TypeScript 里嵌入的字符串。
 */

/**
 * 生成脚本。
 *
 * 参数用 JSON 内联，避免字符串拼接注入问题。
 */
export function buildReadCredentialScript(): string {
  return `(() => {
  function usable(input) {
    if (input.disabled || input.readOnly) return false;
    if (input.type === 'hidden') return false;
    var style = window.getComputedStyle(input);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    var rect = input.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /**
   * 找与这个密码框配对的账号框。
   *
   * 判据从紧到松（与老项目一致）：
   *  1. \`autocomplete="username"\` —— 站点自己声明的，最可信；
   *  2. name/id/placeholder/aria-label 里含账号类关键词；
   *  3. 该表单内**位于密码框之前**的最后一个可见文本框。
   */
  function findUsername(scope, passwordInput) {
    var inputs = Array.prototype.slice.call(scope.querySelectorAll('input'));
    var candidates = inputs.filter(function (input) {
      var type = (input.type || 'text').toLowerCase();
      return type !== 'password' && ['text', 'email', 'tel', ''].indexOf(type) >= 0 && usable(input);
    });
    var match = candidates.find(function (input) {
      return (input.autocomplete || '').toLowerCase() === 'username';
    });
    if (!match) {
      match = candidates.find(function (input) {
        return /user|login|account|email|phone|mobile|name|用户|账号|帐号|邮箱|手机/i.test(
          [input.name, input.id, input.placeholder, input.getAttribute('aria-label') || ''].join(' ')
        );
      });
    }
    if (!match) {
      var passwordIndex = inputs.indexOf(passwordInput);
      match = candidates.filter(function (input) {
        return inputs.indexOf(input) < passwordIndex;
      }).pop();
    }
    return match || null;
  }

  /**
   * 站点常把提示文字直接写在账号框的 \`value\` 上（如 7k7k 的
   * \`value="用户名/邮箱/KK号"\`），点击才清空。这种"从没被用户编辑过的默认文本"
   * 不能当成用户输入的账号。
   */
  function effectiveValue(input) {
    var value = input.value || '';
    if (!value) return '';
    var trimmed = value.trim();
    var hint = (input.getAttribute('placeholder') || input.getAttribute('aria-label') || '').trim();
    var initial = (input.getAttribute('value') || '').trim();
    // HTML 属性里的原始值仍与当前值一致 → 用户没改过 → 是占位文案
    if (hint && initial && trimmed === hint && initial === trimmed) return '';
    return value;
  }

  var passwords = Array.prototype.slice.call(document.querySelectorAll('input[type="password"]'))
    .filter(function (input) { return usable(input) && (input.value || '').length > 0; });

  for (var i = 0; i < passwords.length; i += 1) {
    var passwordInput = passwords[i];
    var scope = passwordInput.form || passwordInput.closest('form') ||
      passwordInput.closest('[role="form"], [class*="login" i], [id*="login" i]') || document;
    var username = findUsername(scope, passwordInput);
    return {
      password: String(passwordInput.value || ''),
      username: username ? effectiveValue(username) : ''
    };
  }
  return null;
})()`
}
