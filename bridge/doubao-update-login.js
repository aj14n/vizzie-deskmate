import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { doubaoCommand } from './doubao-command.js';
import { publicUpdateFailure, updateFailure } from './doubao-update-issues.js';

const png = Buffer.from('89504e470d0a1a0a', 'hex');

async function readLoginImage(filename) {
  if (!path.isAbsolute(filename) || path.extname(filename).toLowerCase() !== '.png') throw updateFailure('doubao_login');
  const info = await fs.lstat(filename);
  if (!info.isFile() || info.size < png.length || info.size > 4 * 1024 * 1024 ||
      (process.getuid && info.uid !== process.getuid())) throw updateFailure('doubao_login');
  const file = await fs.open(filename, 'r');
  try {
    const opened = await file.stat();
    if (opened.ino !== info.ino || opened.dev !== info.dev) throw updateFailure('doubao_login');
    const bytes = await file.readFile();
    if (bytes.length !== info.size || !bytes.subarray(0,png.length).equals(png)) throw updateFailure('doubao_login');
    return bytes;
  } finally { await file.close(); }
}

const title = '登录豆包工作 · 设计同桌';
const instructions = '用飞书或豆包 App 扫码，在手机上确认。登录后会自动继续，请勿转发二维码。';
const macDialog = `
ObjC.import('AppKit')
const app = $.NSApplication.sharedApplication
app.setActivationPolicy($.NSApplicationActivationPolicyAccessory)
const image = $.NSImage.alloc.initWithData($.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile)
if (!image || !image.isValid) throw Error('Invalid image')
const view = $.NSImageView.alloc.initWithFrame($.NSMakeRect(0,0,280,240))
view.imageScaling = $.NSImageScaleProportionallyUpOrDown
view.image = image
const alert = $.NSAlert.alloc.init
alert.icon = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription('qrcode.viewfinder','扫码登录')
alert.messageText = '${title}'
alert.informativeText = '${instructions}'
alert.accessoryView = view
alert.addButtonWithTitle('取消登录')
app.activateIgnoringOtherApps(true)
alert.runModal
`;

const windowsDialog = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$stream = New-Object IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($stream)
$stream.Position = 0
$form = New-Object Windows.Forms.Form
$form.Text = '${title}'
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true
$form.ClientSize = New-Object Drawing.Size(360,382)
$label = New-Object Windows.Forms.Label
$label.SetBounds(20,12,320,64)
$label.Text = '${instructions}'
$label.TextAlign = 'MiddleCenter'
$box = New-Object Windows.Forms.PictureBox
$box.SetBounds(60,80,240,240)
$box.SizeMode = 'Zoom'
$box.Image = [Drawing.Image]::FromStream($stream)
$cancel = New-Object Windows.Forms.Button
$cancel.SetBounds(130,336,100,32)
$cancel.Text = '取消登录'
$cancel.Add_Click({ $form.Close() })
$form.CancelButton = $cancel
$form.Controls.AddRange(@($label,$box,$cancel))
[void]$form.ShowDialog()
$form.Dispose()
$stream.Dispose()`;

// Only the CLI owns the temporary file. Pass validated bytes through stdin so
// the viewer cannot lock the file, keep a recent item or show a stale QR.
function systemViewer(bytes) {
  const options = { windowsHide:true, timeout:300000, stdio:['pipe','ignore','ignore'] };
  const viewer = process.platform === 'darwin'
    ? spawn('/usr/bin/osascript', ['-l','JavaScript','-e',macDialog], options)
    : spawn('powershell.exe', ['-NoProfile','-STA','-EncodedCommand',Buffer.from(windowsDialog,'utf16le').toString('base64')], options);
  viewer.stdin.on('error', () => viewer.kill());
  viewer.stdin.end(bytes);
  return viewer;
}

export async function loginForUpdate(binary, { launch = spawn, show = systemViewer, signal, onImage } = {}) {
  const command = doubaoCommand(binary, ['login','--qr=png']);
  await new Promise((resolve, reject) => {
    const child = launch(command.file, command.args, { signal, windowsHide:true, timeout:300000, stdio:['ignore','pipe','pipe'] });
    let showing = Promise.resolve(), viewer, finished = false;
    function dismiss() {
      const previous = viewer;
      viewer = undefined;
      previous?.kill();
    }
    const onLine = line => {
      if (!line.startsWith('QR_IMAGE=')) return;
      const filename = line.slice('QR_IMAGE='.length).trim();
      showing = showing.then(async () => {
        const bytes = await readLoginImage(filename);
        if (finished) return;
        if (onImage) return onImage(bytes);
        dismiss();
        const current = viewer = show(bytes);
        const cancel = () => { if (current === viewer) child.kill(); };
        current.once('error', cancel);
        current.once('close', cancel);
      });
      showing.catch(() => child.kill());
    };
    for (const stream of [child.stdout,child.stderr]) createInterface({input:stream}).on('line',onLine);
    child.once('error', error => reject(publicUpdateFailure(error)));
    child.once('close', code => {
      finished = true;
      dismiss();
      showing.then(
        () => code === 0 ? resolve() : reject(updateFailure('doubao_login')),
        () => reject(updateFailure('doubao_login')),
      );
    });
  });
}
