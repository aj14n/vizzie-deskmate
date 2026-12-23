const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync,spawnSync} = require('node:child_process');
if (process.getuid() === 0) throw Error('需要以当前用户安装。');
const label = 'com.vizzie.deskmate.setup';
const domain = 'gui/' + process.getuid();
const agents = path.join(os.homedir(),'Library','LaunchAgents');
const plist = path.join(agents,label + '.plist');
fs.mkdirSync(agents,{recursive:true,mode:0o700});
const spec = {
  Label:label, WorkingDirectory:__dirname, ProgramArguments:[path.join(__dirname,'activate')],
  Sockets:{Panel:{SockFamily:'IPv4',SockNodeName:'127.0.0.1',SockServiceName:'4324'}},
};
const temp = plist + '.' + process.pid;
fs.writeFileSync(temp,JSON.stringify(spec),{flag:'wx',mode:0o600});
execFileSync('/usr/bin/plutil',['-convert','xml1',temp]);
fs.renameSync(temp,plist);
spawnSync('/bin/launchctl',['bootout',domain+'/'+label],{stdio:'ignore'});
execFileSync('/bin/launchctl',['bootstrap',domain,plist]);
