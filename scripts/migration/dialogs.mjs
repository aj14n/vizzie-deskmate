import { spawnSync } from 'node:child_process';
import { openUpdateDesktop } from '../../bridge/doubao-update-desktop.js';
import { repairInstruction } from '../../src/doubao-update-help.js';

const macDialog = `on run argv
  set choices to items 2 thru -1 of argv
  tell current application to activate
  set answer to display dialog (item 1 of argv) with title "设计同桌连接器" buttons choices default button (count of choices) cancel button 1
  return button returned of answer
end run`;
const windowsDialog = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$data = ConvertFrom-Json $env:VIZZIE_UPDATE_DIALOG
$form = New-Object Windows.Forms.Form
$form.Text = '设计同桌连接器'
$form.StartPosition = 'CenterScreen'
$form.AutoSize = $true
$form.AutoSizeMode = 'GrowAndShrink'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true
$layout = New-Object Windows.Forms.FlowLayoutPanel
$layout.FlowDirection = 'TopDown'
$layout.WrapContents = $false
$layout.AutoSize = $true
$layout.Padding = New-Object Windows.Forms.Padding(12)
$label = New-Object Windows.Forms.Label
$label.AutoSize = $true
$label.MaximumSize = New-Object Drawing.Size(440,0)
$label.Text = $data.message
$layout.Controls.Add($label)
$row = New-Object Windows.Forms.FlowLayoutPanel
$row.AutoSize = $true
foreach ($name in $data.buttons) {
  $b = New-Object Windows.Forms.Button
  $b.AutoSize = $true
  $b.Text = $name
  $b.Add_Click({ $form.Tag = $this.Text; $form.Close() })
  $row.Controls.Add($b)
  if ($row.Controls.Count -eq 1) { $form.CancelButton = $b }
}
$form.AcceptButton = $b
$layout.Controls.Add($row)
$form.Controls.Add($layout)
[void]$form.ShowDialog()
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::Write($form.Tag)
$form.Dispose()`;

// AppleScript dialogs allow at most three buttons, including cancellation.
export function ask(message, primary, alternate) {
  const buttons = ['稍后再说', ...(alternate ? [alternate] : []), primary];
  const options = {encoding:'utf8', windowsHide:true};
  const result = process.platform === 'darwin'
    ? spawnSync('/usr/bin/osascript', ['-e',macDialog,'--',message,...buttons], options)
    : spawnSync('powershell.exe', ['-NoProfile','-STA','-EncodedCommand',Buffer.from(windowsDialog,'utf16le').toString('base64')],
      {...options,env:{...process.env,VIZZIE_UPDATE_DIALOG:JSON.stringify({message,buttons})}});
  const value = result.stdout?.trim();
  return result.status === 0 && buttons.includes(value) ? value : null;
}
export function chooseArchive() {
  const result = process.platform === 'darwin'
    ? spawnSync('/usr/bin/osascript', ['-e', 'POSIX path of (choose file with prompt "选择下载的正式连接器 ZIP")'], {encoding:'utf8'})
    : spawnSync('powershell.exe', ['-NoProfile','-STA','-Command', "Add-Type -AssemblyName System.Windows.Forms; $f=New-Object System.Windows.Forms.OpenFileDialog; $f.Filter='正式安装包 (*.zip)|*.zip'; if ($f.ShowDialog() -eq 'OK') { [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::Write($f.FileName) }"], {encoding:'utf8'});
  return result.status === 0 ? result.stdout.trim() : '';
}

export async function offerRepair(details) {
  const copy = '复制修复指令';
  if (ask('连接器需要协助修复。复制指令后，请把它发给豆包工作 Agent。',copy) !== copy) return;
  const input = repairInstruction({...details,phase:'migration'});
  const result = process.platform === 'darwin'
    ? spawnSync('/usr/bin/pbcopy',[],{input,env:{...process.env,LC_ALL:'en_US.UTF-8'}})
    : spawnSync('powershell.exe',['-NoProfile','-STA','-Command',"Add-Type -AssemblyName System.Windows.Forms; [Console]::InputEncoding=[Text.UTF8Encoding]::new($false); [Windows.Forms.Clipboard]::SetText([Console]::In.ReadToEnd())"],{input,windowsHide:true});
  if (result.status !== 0) {
    console.log('复制未完成。请回到插件的连接设置，点「复制修复指令」。');
    return;
  }
  if (ask('指令已复制。打开豆包工作，粘贴并发给 Agent。','打开豆包工作') === '打开豆包工作') {
    await openUpdateDesktop('doubaoWork').catch(() => console.log('请手动打开豆包工作，粘贴并发送已复制的指令。'));
  }
}

export async function recoveryAction(problem, details, count) {
  const {issue,userMessage} = problem;
  console.log(userMessage);
  if (issue === 'disk_full') {
    const space = problem.missingBytes ? '请至少腾出 ' + Math.ceil(problem.missingBytes/1024/1024) + ' MB。' : '';
    if (ask(userMessage + space,'打开存储设置') !== '打开存储设置') return;
    await openUpdateDesktop('storage').catch(() => console.log('请打开电脑的存储设置，释放空间。'));
    return ask('释放空间后，可继续这次更新。','继续更新') === '继续更新' ? 'retry' : undefined;
  }
  if (issue === 'doubao_login') {
    return ask(userMessage, '登录豆包工作') === '登录豆包工作' ? issue : undefined;
  }
  if (issue === 'release_changed' || issue === 'uninstalled') {
    console.log('请回到设计同桌插件的连接设置查看当前状态。');
    return;
  }
  if (issue === 'network' || ['package_pending','interrupted','restored','package_invalid'].includes(issue) && count < 2) {
    return ask(userMessage,'重新尝试') === '重新尝试' ? 'retry' : undefined;
  }
  if (issue === 'package_pending') { console.log('请稍后回到连接设置检查正式版本。'); return; }
  await offerRepair({...details,issue});
}
