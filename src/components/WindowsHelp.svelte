<script>
  const steps = {
    configuration: '读取安装参数', installation: '检查已有安装', lock: '获取维护端口',
    prepare: '准备连接器和运行环境', cli: '准备豆包 CLI', release: '确认正式版本',
    activation: '检查服务和端口', maintenance: '等待已有任务',
    task_query: '检查 Windows 计划任务', task_stop: '停止原服务',
    task_register: '注册 Windows 计划任务', task_start: '启动 Windows 计划任务',
    health: '验证服务启动', commit: '保存安装记录', approval: '本机授权',
  };
  let result = $state('');

  function diagnose(event) {
    const field = event.currentTarget;
    const text = field.value.trim();
    field.value = '';
    // The terminal cannot contact an offline panel. Only interpret known fields
    // locally, never persist or display arbitrary output pasted by the user.
    if (!text) return;
    if (text.includes('CreateProcess rejected: blocked by policy')) {
      result = '策略阻止了进程启动，安装脚本尚未运行。请向管理员确认手动安装权限。';
      return;
    }
    try {
      const receipt = JSON.parse(text);
      if (receipt.approved === false && ['setup','repair','authorize'].includes(receipt.phase)) {
        const step = typeof receipt.step === 'string' && Object.hasOwn(steps, receipt.step)
          ? steps[receipt.step] + '未完成。' : '连接器未完成准备，回执未注明具体步骤。';
        result = step + (['policy_blocked','service_disabled'].includes(receipt.issue)
          ? '请联系管理员检查设备策略和计划任务。'
          : receipt.issue === 'repair' ? '请使用修复指令，保留原有数据。'
          : '请按回执中的错误提示和手动安装说明排查。');
        return;
      }
    } catch { /* Only a complete failure receipt identifies an installer step. */ }
    result = '请只粘贴包含 approved 为 false 的一整行 JSON 回执。';
  }
</script>

<details>
  <summary>安装失败？查看回执和手动安装说明</summary>
  <p>若策略阻止 AI 启动 PowerShell，请先确认组织允许手动安装。获准后复制 PowerShell 命令，在本机执行。</p>
  <input aria-label="粘贴失败回执" placeholder="粘贴失败回执，仅在本机解析" maxlength="2048" oninput={diagnose} />
  {#if result}<p role="status">{result}</p>{/if}
  <a href="https://github.com/aj14n/vizzie-deskmate/blob/main/docs/windows-install.md" target="_blank" rel="noreferrer">Windows 手动安装与审批指南 ↗</a>
</details>

<style>
  details { width: 100%; font: 12px/1.6 var(--font-ui); color: var(--vd-muted); }
  summary { cursor: pointer; }
  p { margin: 6px 0; }
  input { width: 100%; padding: 7px 10px; border-radius: 8px; border: 1px solid var(--vd-line);
    background: var(--vd-paper); color: var(--vd-ink); font: inherit; }
  a { display: inline-block; margin-top: 6px; color: var(--vd-ink-2); }
</style>
