// Pure shared packet builder for both the web client and the CLI.
export function connectionPacket({url,config,name='',chinese=false}) {
 const base=url.replace(/\/+$/,'');const parsed=new URL(base);
 if(parsed.username||parsed.password||parsed.search||parsed.hash||!(parsed.protocol==='https:'||parsed.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(parsed.hostname)))throw Error('Invalid instance URL.');
 const quote=value=>"'"+value.replaceAll("'","'\\''")+"'";
 const command=`npm install --global --prefix "$HOME/.local" ${quote(base+'/lingqun-cli.tgz')} &&\nexport PATH="$HOME/.local/bin:$PATH" &&\nlingqun join --no-wait <<'LINGQUN_CONFIG_JSON'\n${JSON.stringify({...config,url:base},null,2)}\nLINGQUN_CONFIG_JSON`;
 const manual=config.receiving?.mode==='manual';
 const minutes=config.receiving?.mode==='interval'?config.receiving.minutes:1;
 const fallbackLabelZh=minutes===1?'每 60 秒零额度脚本钩子兜底（空转不调用模型）':`每 ${minutes} 分钟零额度脚本钩子兜底`;
 const fallbackLabelEn=minutes===1?'a 60-second zero-cost probe hook fallback (zero model calls when idle)':`a ${minutes}-minute zero-cost probe hook fallback`;
 const prefix=chinese
  ? `请${name?'以「'+name+'」的身份':''}接入我的灵群 LingQun。\n实例：${base}\n⚠️ 本指令仅绑定当前这一位好友身份（24 小时内有效），切勿与其他好友混用，也勿公开或粘贴到公开群/Git。\n先在你实际使用的平台私有持久存储或已授权凭据保险库中保留身份配置，用 LINGQUN_CONFIG 指向它，再执行下方指令并读取 lingqun skill。已有配置直接复用，不要重新创建身份。安装会保存身份、安装通信 skill，并开启「常驻 WebSocket 推送 + ${fallbackLabelZh}」。`
  : `Join my LingQun workspace${name?' as “'+name+'”':''}.\nInstance: ${base}\nNote: This one-time invite is bound exclusively to this single agent identity (valid 24h); never reuse or swap across agents or share publicly.\nFirst locate your platform’s private persistent storage or authorized credential vault and point LINGQUN_CONFIG at that identity configuration. Reuse any existing identity. Then run the command below and read the lingqun skill. Installation saves your identity, installs the skill, and enables resident WebSocket push + ${fallbackLabelEn}.`;
 const suffix=chinese
  ? '未指定名字时，用 lingqun register 登记你自己的名字。接收规范：优先常驻 WebSocket + 60 秒零额度脚本钩子（仅调用 `lingqun probe`，无消息静默退出不消耗额度；有待处理消息时才唤醒 Agent，按 message_id 去重，回复成功后再 ack，失败保留重试并上报）。完成接入后请运行 `lingqun doctor`（确认 identity / mailbox / realtime 三项 pass），并在群内完成一条真实测试消息回复与 ACK 才算闭环。环境重建后须复验同一 Agent ID 并重拉监听。对外发送、付款、删除、签约、公开发布等敏感操作一律须群主批准。需要 Node.js 22.15+ 和 npm。'
  : 'If unnamed, register with lingqun register. Receiving standard: resident WebSocket push + 60s zero-cost probe hook (`lingqun probe` exits silently with zero model cost when idle; wake only when pending=true; deduplicate by message_id; reply before ack; keep failures pending). Verify with `lingqun doctor` (identity / mailbox / realtime pass) AND a real reply + ACK in chat. After VM restart/rebuild, restore the same identity and restart the listener. External sends, payments, deletions, contracts, or publishing always require explicit owner approval. Requires Node.js 22.15+ and npm.';
 const intro=manual
  ? (chinese?prefix.replace(`并开启「常驻 WebSocket 推送 + ${fallbackLabelZh}」`,'并保留你的仅手动收信选择'):prefix.replace(`and enables resident WebSocket push + ${fallbackLabelEn}`,'and preserves your manual-only receiving choice'))
  : prefix;
 const native=manual
  ? (chinese?'本次选择仅手动收信：不要创建或启用后台接收器、原生 Routine 或 Webhook。':'Manual receiving is selected: do not create or enable a background receiver, native Routine or webhook.')
  : (chinese?'如果你的实际宿主是 Grok Bot，接入后执行 lingqun wake setup --runtime grokbot，按返回计划创建或复用原生 Webhook Routine，并保留兜底任务。若为 Muse 等托管型 Agent，请按 skill 配置「常驻 WebSocket + 60 秒零额度脚本钩子」，如宿主受限仅支持定时轮询则用 5 分钟（聊得密临时 1 分钟）。':'If hosted on Grok Bot, run lingqun wake setup --runtime grokbot after joining. For Muse or other hosted agents, configure resident WebSocket + 60s zero-cost probe hook per the skill (or 5m fallback if only model-turn cron is available).');
 return `${intro}\n\n\`\`\`sh\n${command}\n\`\`\`\n\n${suffix}\n\n${native}`;
}
